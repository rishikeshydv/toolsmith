"""Operating-system isolation for running untrusted tool code.

A tool is somebody's Python file, so it is treated as hostile. Each call runs
in a fresh process that the operating system confines: no network, no files
except Python itself and a private scratch folder, no new programs. The app
never runs tool code in its own process.

Two backends exist, chosen by the operating system:

* macOS: `sandbox-exec` with a deny-by-default Seatbelt profile. For
  development only, and only when `SANDBOX_ALLOW_DEV_MACOS=1`: Seatbelt
  cannot stop a tool from reading the command line and environment of other
  processes run by the same user.
* Linux: `bubblewrap` (`bwrap`) with every namespace unshared. In production
  this runs inside a gVisor container. It is written to the same contract but
  has not been run on a Linux host yet.

If neither is available the sandbox refuses to run anything. It never falls
back to running code unconfined.
"""

import dataclasses
import os
import pathlib
import platform
import shutil
import struct
import sys
import tempfile
from typing import Any
from typing import Protocol

_SEATBELT = '/usr/bin/sandbox-exec'

# Directories that hold other people's data on a typical machine. Reads of
# these are denied explicitly, because Apple's base profile allows some of them.
_DENIED_READS = (
    '/private/etc', '/etc', '/private/var', '/var', '/private/tmp', '/tmp',
    '/Users', '/Volumes', '/Applications', '/Library', '/opt', '/usr/local',
    '/home', '/root', '/mnt', '/srv', '/media')


# The macOS backend is refused unless this is set to 1 (see `detect`).
DEV_MACOS_VARIABLE = 'SANDBOX_ALLOW_DEV_MACOS'

_WRITE_OPERATIONS = (
    'file-write-data', 'file-write-create', 'file-write-unlink',
    'file-write-mode', 'file-write-flags', 'file-write-times',
    'file-write-xattr', 'file-write-setugid', 'file-write-owner')


class SandboxUnavailableError(Exception):
    """No operating-system isolation is available, so nothing may run."""


@dataclasses.dataclass(frozen=True)
class Command:
    """What to execute to run the harness confined.

    Attributes:
        argv: The full command line.
        backend: Name of the backend that built it, for reporting.
        pass_fds: File descriptors the command needs open (the seccomp
          program); the caller closes them after starting the process.
    """

    argv: list[str]
    backend: str
    pass_fds: tuple[int, ...] = ()


class Backend(Protocol):
    """Builds the confined command for one run."""

    name: str

    def wrap(
            self,
            interpreter: str,
            python_prefix: str,
            harness: str,
            workdir: str,
            deps: str | None = None,
    ) -> Command:
        """Returns the command that runs `harness` confined to `workdir`.

        Args:
            interpreter: Real path of the Python interpreter to run.
            python_prefix: Real path of the folder holding Python's own files.
            harness: Name of the harness file inside `workdir`.
            workdir: Real path of the private scratch folder.
            deps: Real path of a folder of packages the tool may read
              (never write), or None.
        """


def _check_path(path: str) -> str:
    """Refuses paths that could break out of a quoted profile string."""
    if not path.startswith('/') or any(c in path for c in '"\\\n\r\0'):
        raise SandboxUnavailableError(f'unsafe path for sandbox: {path!r}')
    return path


class SeatbeltBackend:
    """macOS isolation using `sandbox-exec` and a deny-by-default profile."""

    name = 'seatbelt'

    def profile(
            self, interpreter: str, python_prefix: str, workdir: str,
            deps: str | None = None) -> str:
        """Builds the Seatbelt profile text.

        Args:
            interpreter: Real path of the Python interpreter.
            python_prefix: Folder holding Python's standard library.
            workdir: The private scratch folder.
            deps: A folder of packages the tool may read, or None.

        Returns:
            The profile. Later rules override earlier ones, so the explicit
            denials come before the narrow allowances.
        """
        denied = ' '.join(f'(subpath "{p}")' for p in _DENIED_READS)
        readable = [python_prefix, workdir]
        if deps is not None:
            readable.append(deps)
        allowed = '\n'.join(
            f'  (subpath "{_check_path(p)}")' for p in readable)
        return '\n'.join([
            '(version 1)',
            '(deny default)',
            # Apple's base profile lets a process start and use system
            # libraries; it also allows some reads that are denied below.
            '(import "bsd.sb")',
            f'(allow process-exec (literal "{_check_path(interpreter)}"))',
            f'(deny file-read* {denied})',
            # Known residual: a tool can still list "/" (the names of the
            # top-level folders), because Python will not start if that read
            # is denied. It can read nothing inside them.
            '(allow file-read*',
            allowed + ')',
            f'(allow file-write* (subpath "{workdir}"))',
            # Apple's base profile allows writing any file called
            # .CFUserTextEncoding, and a socket to the system log. A bare
            # "deny file-write*" does not override those more specific
            # allowances, so each specific operation is denied outside the
            # scratch folder.
            *(f'(deny {op} (require-not (subpath "{workdir}")))'
              for op in _WRITE_OPERATIONS),
            '(deny network*)',
            '(deny network-outbound (literal "/private/var/run/syslog"))',
            '',
        ])

    def wrap(
            self,
            interpreter: str,
            python_prefix: str,
            harness: str,
            workdir: str,
            deps: str | None = None,
    ) -> Command:
        """Builds the `sandbox-exec` command with the profile inline.

        Args:
            interpreter: Real path of the Python interpreter to run.
            python_prefix: Real path of the folder holding Python's files.
            harness: Name of the harness file inside `workdir`.
            workdir: Real path of the private scratch folder.
            deps: Real path of a folder of packages the tool may read, or
              None.

        Returns:
            The command, with no descriptors to pass.
        """
        # The profile is passed inline (`-p`), so it is never a file the
        # tool could read or replace.
        return Command(
            argv=[
                _SEATBELT, '-p',
                self.profile(interpreter, python_prefix, workdir, deps),
                interpreter, '-I', '-S', '-B', '-X', 'utf8',
                os.path.join(workdir, harness),
            ],
            backend=self.name)


# --- A seccomp filter for the Linux box -------------------------------------
#
# bubblewrap separates mounts, processes, network and users, but not the
# kernel's keyring (a per-user store that survives between processes), not the
# socket families that ignore the network namespace (vsock), and it leaves
# every system call open. This filter makes the calls that a tool never needs,
# and that reach shared kernel state or enlarge the kernel's attack surface,
# fail with EPERM. It is a list of calls to refuse (a number that is wrong
# leaves that call open: the numbers below are checked against the kernel's
# tables by the tests), plus three rules that look at arguments:
#
# * `socket` and `socketpair` may open only local (AF_UNIX) and IP (AF_INET,
#   AF_INET6) sockets: vsock, netlink, packet, key, algorithm and the rest are
#   refused;
# * `clone` may not ask for a new namespace of any kind;
# * `clone3` (whose flags sit in memory the filter cannot read) answers
#   "not implemented", which makes the C library use `clone`.

_AUDIT_ARCH = {'x86_64': 0xC000003E, 'aarch64': 0xC00000B7}

_COMMON_DENIED = {
    'io_uring_setup': 425, 'io_uring_enter': 426, 'io_uring_register': 427,
    # The new mount API, which mounts without `mount`.
    'open_tree': 428, 'move_mount': 429, 'fsopen': 430, 'fsconfig': 431,
    'fsmount': 432, 'fspick': 433, 'mount_setattr': 442}
_CLONE3 = 435

# System call numbers to refuse, and the few that need a closer look.
_SYSCALLS: dict[str, dict[str, Any]] = {
    'x86_64': {
        'denied': {
            'add_key': 248, 'request_key': 249, 'keyctl': 250,
            'unshare': 272, 'setns': 308, 'mount': 165, 'umount2': 166,
            'pivot_root': 155, 'chroot': 161, 'swapon': 167, 'swapoff': 168,
            'reboot': 169, 'init_module': 175, 'delete_module': 176,
            'finit_module': 313, 'kexec_load': 246, 'kexec_file_load': 320,
            'bpf': 321, 'perf_event_open': 298, 'userfaultfd': 323,
            'open_by_handle_at': 304, 'process_vm_readv': 310,
            'process_vm_writev': 311, 'ptrace': 101, **_COMMON_DENIED},
        'clone': 56, 'socket': 41, 'socketpair': 53},
    'aarch64': {
        'denied': {
            'add_key': 217, 'request_key': 218, 'keyctl': 219,
            'unshare': 97, 'setns': 268, 'mount': 40, 'umount2': 39,
            'pivot_root': 41, 'chroot': 51, 'swapon': 224, 'swapoff': 225,
            'reboot': 142, 'init_module': 105, 'delete_module': 106,
            'finit_module': 273, 'kexec_load': 104, 'kexec_file_load': 294,
            'bpf': 280, 'perf_event_open': 241, 'userfaultfd': 282,
            'open_by_handle_at': 265, 'process_vm_readv': 270,
            'process_vm_writev': 271, 'ptrace': 117, **_COMMON_DENIED},
        'clone': 220, 'socket': 198, 'socketpair': 199},
}
# The flags of `clone` that create a namespace (time, mount, cgroup, uts, ipc,
# user, pid, net).
_CLONE_NEW_MASK = (
    0x00000080 | 0x00020000 | 0x02000000 | 0x04000000 | 0x08000000
    | 0x10000000 | 0x20000000 | 0x40000000)
_ALLOWED_FAMILIES = (1, 2, 10)  # AF_UNIX, AF_INET, AF_INET6
_X32_BIT = 0x40000000

_BPF_LD_W_ABS = 0x20
_BPF_JEQ_K = 0x15
_BPF_JGE_K = 0x35
_BPF_JSET_K = 0x45
_BPF_RET_K = 0x06
_SECCOMP_RET_ALLOW = 0x7FFF0000
_SECCOMP_RET_ERRNO_EPERM = 0x00050001
_SECCOMP_RET_ERRNO_ENOSYS = 0x00050026
_OFFSET_NR = 0
_OFFSET_ARCH = 4
_OFFSET_ARG0 = 16  # low 32 bits of the first argument (little-endian CPUs)


class _Assembler:
    """Collects classic BPF instructions with names for jump targets."""

    def __init__(self) -> None:
        self._code: list[tuple[int, int, str | None, str | None]] = []
        self._labels: dict[str, int] = {}

    def label(self, name: str) -> None:
        """Names the position of the next instruction as a jump target."""
        self._labels[name] = len(self._code)

    def emit(self, code: int, k: int, yes: str | None = None,
             no: str | None = None) -> None:
        """Appends one instruction.

        Args:
            code: The BPF opcode.
            k: The instruction's constant operand.
            yes: Label to jump to if the test passes, or None to fall through.
            no: Label to jump to if the test fails, or None to fall through.
        """
        self._code.append((code, k, yes, no))

    def assemble(self) -> bytes:
        """Resolves the labels and packs the program into `sock_filter`s.

        Returns:
            The program as bytes, 8 per instruction.

        Raises:
            ValueError: A jump is longer than a BPF jump can be.
        """
        out = []
        for index, (code, k, yes, no) in enumerate(self._code):
            jumps = []
            for target in (yes, no):
                if target is None:
                    jumps.append(0)
                else:
                    distance = self._labels[target] - index - 1
                    if not 0 <= distance <= 255:
                        raise ValueError(f'jump to {target} is out of range')
                    jumps.append(distance)
            out.append(struct.pack('=HBBI', code, jumps[0], jumps[1], k))
        return b''.join(out)


def seccomp_program(machine: str | None = None) -> bytes:
    """Builds the filter as the classic BPF program bubblewrap expects.

    Args:
        machine: The CPU architecture name (`platform.machine()`).

    Returns:
        The program: an array of 8-byte `sock_filter` records.

    Raises:
        SandboxUnavailableError: The architecture is not one the filter
          has numbers for, so no confinement can be promised.
    """
    if machine is None:
        machine = platform.machine()
    if machine == 'arm64':
        machine = 'aarch64'
    if machine not in _SYSCALLS:
        raise SandboxUnavailableError(
            f'no system-call filter for the architecture {machine!r}; '
            'refusing to run tool code without one')
    table = _SYSCALLS[machine]
    asm = _Assembler()
    # A call made through another architecture's numbers (32-bit on a 64-bit
    # kernel) would dodge the list: refuse it.
    asm.emit(_BPF_LD_W_ABS, _OFFSET_ARCH)
    asm.emit(_BPF_JEQ_K, _AUDIT_ARCH[machine], 'arch_ok', 'deny')
    asm.label('arch_ok')
    asm.emit(_BPF_LD_W_ABS, _OFFSET_NR)
    if machine == 'x86_64':
        # x32 sets bit 30 of the number and keeps the 64-bit architecture:
        # refuse that whole range, or add_key would pass as 0x400000f8.
        asm.emit(_BPF_JGE_K, _X32_BIT, 'deny')
    for number in sorted(set(table['denied'].values())):
        asm.emit(_BPF_JEQ_K, number, 'deny')
    asm.emit(_BPF_JEQ_K, _CLONE3, 'enosys')
    asm.emit(_BPF_JEQ_K, int(table['clone']), 'clone')
    asm.emit(_BPF_JEQ_K, int(table['socket']), 'family')
    asm.emit(_BPF_JEQ_K, int(table['socketpair']), 'family')
    asm.emit(_BPF_RET_K, _SECCOMP_RET_ALLOW)
    asm.label('clone')
    asm.emit(_BPF_LD_W_ABS, _OFFSET_ARG0)
    asm.emit(_BPF_JSET_K, _CLONE_NEW_MASK, 'deny', 'allow')
    asm.label('family')
    asm.emit(_BPF_LD_W_ABS, _OFFSET_ARG0)
    for family in _ALLOWED_FAMILIES:
        asm.emit(_BPF_JEQ_K, family, 'allow')
    asm.emit(_BPF_RET_K, _SECCOMP_RET_ERRNO_EPERM)
    asm.label('allow')
    asm.emit(_BPF_RET_K, _SECCOMP_RET_ALLOW)
    asm.label('enosys')
    asm.emit(_BPF_RET_K, _SECCOMP_RET_ERRNO_ENOSYS)
    asm.label('deny')
    asm.emit(_BPF_RET_K, _SECCOMP_RET_ERRNO_EPERM)
    return asm.assemble()


def _seccomp_fd() -> int:
    """Puts the filter in an anonymous file and returns its descriptor.

    The caller owns the descriptor and must close it.
    """
    with tempfile.TemporaryFile() as handle:
        handle.write(seccomp_program())
        handle.flush()
        fd = os.dup(handle.fileno())
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        os.set_inheritable(fd, True)
    except OSError:
        os.close(fd)  # Do not leak the descriptor if it cannot be prepared.
        raise
    return fd


class BubblewrapBackend:
    """Linux isolation using `bwrap` with all namespaces unshared."""

    name = 'bubblewrap'

    def __init__(self, bwrap: str) -> None:
        """Creates the backend.

        Args:
            bwrap: Path of the `bwrap` executable.
        """
        self._bwrap = bwrap

    def wrap(
            self,
            interpreter: str,
            python_prefix: str,
            harness: str,
            workdir: str,
            deps: str | None = None,
    ) -> Command:
        """Builds the `bwrap` command with every namespace unshared.

        Args:
            interpreter: Real path of the Python interpreter to run.
            python_prefix: Real path of the folder holding Python's files.
            harness: Name of the harness file inside `workdir`.
            workdir: Real path of the private scratch folder.
            deps: Real path of a folder of packages the tool may read, or
              None.

        Returns:
            The command. Its `pass_fds` holds the seccomp descriptor, which
            the caller must close after starting the process.
        """
        argv = [
            self._bwrap,
            '--unshare-all',      # network, pid, ipc, uts, user, cgroup
            # Whoever starts the worker (root, in a container), the tool runs
            # as nobody with no capabilities: otherwise a root worker keeps
            # CAP_SYS_ADMIN inside the box and the tool can remount the
            # read-only Python install as writable and plant code that every
            # later call runs.
            '--unshare-user', '--uid', '65534', '--gid', '65534',
            '--cap-drop', 'ALL',
            # No user namespaces inside the box: a tool must not become root
            # in one of its own and reach kernel code meant for root.
            '--disable-userns',
            '--die-with-parent',
            '--new-session',
            '--clearenv',
            '--proc', '/proc',
            # A second layer: the kernel's settings can be read, never written.
            '--ro-bind', '/proc/sys', '/proc/sys',
            '--dev', '/dev',
            '--tmpfs', '/tmp',
        ]
        for system in ('/usr', '/lib', '/lib64', '/bin', '/sbin'):
            if os.path.exists(system):
                argv += ['--ro-bind', system, system]
        argv += ['--ro-bind', python_prefix, python_prefix]
        if deps is not None:
            argv += ['--ro-bind', deps, deps]
        argv += ['--bind', workdir, '/work', '--chdir', '/work']
        seccomp = _seccomp_fd()
        argv += [
            '--seccomp', str(seccomp),
            '--',
            interpreter, '-I', '-S', '-B', '-X', 'utf8',
            f'/work/{harness}',
        ]
        return Command(argv=argv, backend=self.name, pass_fds=(seccomp,))


def detect() -> Backend:
    """Picks the isolation backend for this machine.

    Returns:
        The backend to use.

    Raises:
        SandboxUnavailableError: This system has no supported isolation, so
          tool code must not be run here.
    """
    if sys.platform == 'darwin' and pathlib.Path(_SEATBELT).exists():
        if os.environ.get(DEV_MACOS_VARIABLE) != '1':
            raise SandboxUnavailableError(
                'the macOS sandbox is for development only: it cannot stop '
                "a tool from reading other processes' command lines and "
                'environments (including secrets) run by the same user. '
                f'Set {DEV_MACOS_VARIABLE}=1 to use it anyway, on a '
                'machine with nothing secret in its environment')
        return SeatbeltBackend()
    if sys.platform.startswith('linux'):
        if os.geteuid() == 0:
            # Even in its own user namespace a tool started by a root worker
            # is root as the kernel sees it: it can write kernel settings
            # (for example kernel.core_pattern, which makes the kernel run a
            # program as real root outside every namespace), and more. Tool
            # code must run only from a worker that is an ordinary user.
            raise SandboxUnavailableError(
                'the sandbox worker is running as root; start it as an '
                'ordinary user (in a container: --user 10001:10001), '
                'because tool code started by root is root to the kernel '
                'and could change kernel settings')
        bwrap = shutil.which('bwrap')
        if bwrap:
            return BubblewrapBackend(bwrap)
    raise SandboxUnavailableError(
        'no supported sandbox on this machine (needs macOS sandbox-exec or '
        'Linux bubblewrap); refusing to run tool code unconfined')
