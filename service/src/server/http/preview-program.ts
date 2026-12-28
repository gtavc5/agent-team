import { resolve } from "node:path";
import { bundlePreview } from "../../../../scripts/preview-program";

// Source-mode servers compile on import. The packaged server embeds the result.
export default bundlePreview(resolve(__dirname, "../../../..")).source;
