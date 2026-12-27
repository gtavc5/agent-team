import { memo, useEffect, useState } from "react";
import Markdown from "react-markdown";
import { prepareSource } from "../chat/mdSource";

// A result is a single navigation target. Don't fetch embedded media or nest
// clickable links, file references and code-card actions inside an option.
export default memo(function Snippet({ text }: { text: string }) {
  const source = prepareSource(text);
  const [math, setMath] = useState<typeof import("../chat/mathPlugins")>();
  useEffect(() => {
    if (source.hasMath && !math) void import("../chat/mathPlugins").then(setMath, () => {});
  }, [source.hasMath, math]);
  if (source.hasMath && !math) return text;
  return (
    <Markdown
      disallowedElements={["a", "img"]}
      unwrapDisallowed
      remarkPlugins={source.hasMath && math ? [[...math.mathRemark]] : []}
      rehypePlugins={source.hasMath && math ? [[...math.mathRehype]] : []}
    >
      {source.text}
    </Markdown>
  );
});
