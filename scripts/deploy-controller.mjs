// Retain the installed controller entry point; all controller policy is typed.
import { pathToFileURL } from "node:url";
import { runController } from "./deploy-controller.ts";
export { controlRequest, deploy, gcReleases, serviceManager } from "./deploy-controller.ts";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runController();
