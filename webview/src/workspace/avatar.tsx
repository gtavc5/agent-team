import { useState, type CSSProperties } from "react";
import type { AgentInfo } from "../domain/client";

export function isImageAvatar(avatar: string): boolean {
  return (
    avatar.includes("/") ||
    avatar.endsWith(".jpg") ||
    avatar.endsWith(".png") ||
    avatar.endsWith(".webp")
  );
}

function AvatarContent({
  avatar,
  color,
  name,
  size = 28,
  title,
  inline = false,
}: {
  avatar: string;
  color: string;
  name: string;
  size?: number;
  title?: string;
  inline?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const isImg = !failed && isImageAvatar(avatar);
  const Component = inline ? "span" : "div";
  return (
    <Component
      className={`agent-avatar${size <= 24 ? " agent-avatar-compact" : ""}`}
      data-inline={(inline && !failed) || undefined}
      style={{ "--avatar-color": color, "--avatar-size": `${size}px` } as CSSProperties}
      title={title ?? name}
    >
      {isImg ? (
        <img src={avatar} onError={() => setFailed(true)} alt={name} />
      ) : failed ? (
        (Array.from(name.trim())[0]?.toUpperCase() ?? "?")
      ) : (
        avatar
      )}
    </Component>
  );
}

export function Avatar(props: Parameters<typeof AvatarContent>[0]) {
  return <AvatarContent key={props.avatar} {...props} />;
}

export function AgentAvatar({
  agent,
  size = 28,
  inline = false,
}: {
  agent: AgentInfo;
  size?: number;
  inline?: boolean;
}) {
  return (
    <Avatar
      avatar={agent.avatar}
      color={agent.color}
      name={agent.name}
      size={size}
      title={`${agent.name} (${agent.model})`}
      inline={inline}
    />
  );
}
