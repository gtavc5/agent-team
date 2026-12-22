import { imageDownloadLink } from "./downloadUrl";
import { Icon } from "./Icon";
import "./attachment-chip.css";

export function AttachmentChip({
  name,
  url,
  onRemove,
}: {
  name: string;
  url?: string;
  onRemove?: () => void;
}) {
  const link = url ? imageDownloadLink(url, name) : null;
  const label = (
    <>
      <Icon name="files" />
      <span className="clip">{name}</span>
    </>
  );
  return (
    <span className="attachment-chip" title={name}>
      {link ? (
        <a className="attachment-chip-label" href={link.href} download={link.download}>
          {label}
        </a>
      ) : (
        <span className="attachment-chip-label">{label}</span>
      )}
      {onRemove && (
        <button
          className="btn-inline icon-btn attachment-chip-remove"
          type="button"
          aria-label={`Remove ${name}`}
          title={`Remove ${name}`}
          onClick={onRemove}
        >
          <Icon name="close" />
        </button>
      )}
    </span>
  );
}
