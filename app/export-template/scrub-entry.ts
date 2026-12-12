// Entry point for the credential scrubber that ships inside every export:
// the very same code the app uses, bundled into the project as `scrub.js`.
export { scrubAndCut, scrubText } from "../src/server/scrub";
export { needlesFor } from "../src/server/needles";
