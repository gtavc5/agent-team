import type { CSSProperties } from "react";
import type { AgentInfo } from "../state/useServer";

export function isImageAvatar(avatar: string): boolean {
  return (
    avatar.includes("/") ||
    avatar.endsWith(".jpg") ||
    avatar.endsWith(".png") ||
    avatar.endsWith(".webp")
  );
}

export function Avatar({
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
  const isImg = isImageAvatar(avatar);
  const Component = inline ? "span" : "div";
  return (
    <Component
      className={`agent-avatar${size <= 24 ? " agent-avatar-compact" : ""}`}
      style={
        {
          "--avatar-color": color,
          width: size,
          height: size,
          background: isImg ? "transparent" : inline ? "var(--bg-tertiary)" : color,
          color: inline && !isImg ? "var(--text-primary)" : undefined,
          fontSize: size * 0.5,
        } as CSSProperties
      }
      title={title ?? name}
    >
      {isImg ? (
        <img
          src={avatar}
          alt={name}
          style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover" }}
        />
      ) : (
        avatar
      )}
    </Component>
  );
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
