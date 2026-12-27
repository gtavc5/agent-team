import { useEffect, useRef, useState } from "react";
import { Icon } from "../ui/Icon";
import "./MediaPlayer.css";

export function MediaPlayer({
  kind,
  src,
  name,
}: {
  kind: "video" | "audio";
  src: string;
  name: string;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = video.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && !element.paused) element.pause();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [failed]);

  if (failed)
    return (
      <a href={src} target="_blank" rel="noopener noreferrer">
        Open raw · {name}
      </a>
    );
  if (kind === "audio")
    return (
      <audio
        className="media-audio"
        aria-label={name}
        controls
        preload="metadata"
        src={src}
        onError={() => setFailed(true)}
      />
    );
  return (
    <span className="media-video">
      <video
        ref={video}
        aria-label={name}
        controls
        playsInline
        preload="metadata"
        src={src.includes("#") ? src : `${src}#t=0.001`}
        onError={() => setFailed(true)}
        onPlay={() => setStarted(true)}
      />
      {!started && (
        <button
          type="button"
          className="media-play"
          title="Play video"
          aria-label={`Play ${name}`}
          onClick={() =>
            void video.current?.play().catch((error: DOMException) => {
              if (error.name !== "AbortError") setFailed(true);
            })
          }
        >
          <Icon name="play" />
        </button>
      )}
    </span>
  );
}
