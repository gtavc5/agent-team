import type { Root, RootContent } from "hast";
import { CopyButton } from "../ui/CopyButton";
import { createSlugger } from "./documentLinks";

import type { MdNode } from "../chat/markdownExtensions";
import type { ComponentProps } from "react";
import type { ExtraProps } from "react-markdown";
function mdNodeText(node: MdNode): string {
  if (typeof node.value === "string") return node.value;
  if (!node.children) return "";
  return node.children.map(mdNodeText).join("");
}

function remarkHeadingSlugs(prefix: string) {
  return () => {
    const slug = createSlugger();
    const walk = (node: MdNode) => {
      if (node.type === "heading") {
        const idSlug = slug(mdNodeText(node));
        node.data = {
          ...node.data,
          hProperties: {
            ...(node.data?.hProperties ?? {}),
            id: `${prefix}-${idSlug}`,
            "data-md-slug": idSlug,
          },
        };
        return;
      }
      if (node.children) for (const child of node.children) walk(child);
    };
    return walk;
  };
}

// Scopes GFM footnote IDs and hrefs to a document instance so multiple open
// markdown previews never collide on global #user-content-fn-* IDs.
function rehypeScopeFootnotes(prefix: string) {
  const scopeId = (id: string) =>
    id === "footnote-label" || id.startsWith("user-content-fn") ? `${prefix}-${id}` : id;
  const walk = (node: Root | RootContent) => {
    if (node.type === "element") {
      const props = (node.properties ?? {}) as Record<string, unknown>;
      if (typeof props.id === "string") {
        props.id = scopeId(props.id);
      }
      if (typeof props.href === "string" && props.href.startsWith("#")) {
        const frag = props.href.slice(1);
        const scoped = scopeId(frag);
        if (scoped !== frag) props.href = `#${scoped}`;
      }
      for (const attr of ["ariaDescribedBy", "ariaLabelledBy"] as const) {
        const val = props[attr];
        if (typeof val === "string") {
          props[attr] = scopeId(val);
        } else if (Array.isArray(val)) {
          props[attr] = (val as unknown[]).map((v) => (typeof v === "string" ? scopeId(v) : v));
        }
      }
      for (const child of node.children) walk(child);
    } else if (node.type === "root") {
      for (const child of node.children) walk(child);
    }
  };
  return () => (tree: Root) => walk(tree);
}
function makeHeading(fileName: string, Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
  return function MdHeading({
    children,
    node: _node,
    ...rest
  }: ComponentProps<typeof Tag> & ExtraProps & { "data-md-slug"?: string }) {
    const slug = rest["data-md-slug"];
    if (!slug) {
      return <Tag {...rest}>{children}</Tag>;
    }
    const link = `./${encodeURIComponent(fileName)}#${slug}`;
    return (
      <div className={`md-heading-wrap md-heading-${Tag}`}>
        <Tag {...rest}>{children}</Tag>
        <CopyButton
          variant="anchor"
          className="md-heading-anchor"
          label="Copy link to section"
          source={link}
          text={() => link}
        />
      </div>
    );
  };
}

export function documentPlugins(prefix: string, fileName: string) {
  return {
    remarkPlugins: [remarkHeadingSlugs(prefix)],
    rehypePlugins: [rehypeScopeFootnotes(prefix)],
    components: {
      h1: makeHeading(fileName, "h1"),
      h2: makeHeading(fileName, "h2"),
      h3: makeHeading(fileName, "h3"),
      h4: makeHeading(fileName, "h4"),
      h5: makeHeading(fileName, "h5"),
      h6: makeHeading(fileName, "h6"),
    },
  };
}
