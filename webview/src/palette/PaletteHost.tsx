import { useRef, useState, type ComponentProps } from "react";
import { isImeKeyEvent } from "../ui/ime";
import { Icon } from "../ui/Icon";
import { DialogFrame } from "../workspace/DialogFrame";
import { LazyOverlay } from "../workspace/LazyOverlay";
import type { Picker } from "./CommandPalette";
import "./palette.css";

const loadPalette = () => import("./CommandPalette");

export function PaletteHost(
  props: Omit<
    ComponentProps<typeof import("./CommandPalette").default>,
    "initial" | "picker" | "setPicker"
  >,
) {
  const [picker, setPicker] = useState<Picker>();
  // Keep the modal and the first keystrokes while the search chunk loads.
  const initial = useRef({
    text: "",
    move: 0,
    enter: false,
    focused: false,
    compositionEnd: -Infinity,
  }).current;
  return (
    <DialogFrame
      title="Command palette"
      className="palette"
      initialFocus={props.focusSearch ? undefined : null}
      overlayClass="palette-overlay"
      onClose={props.onClose}
      onEscape={picker ? () => setPicker(undefined) : props.onClose}
    >
      <LazyOverlay
        loader={loadPalette}
        properties={{ ...props, initial, picker, setPicker }}
        loading={
          <div className="palette-input">
            <Icon name="search" />
            <input
              data-dialog-focus
              placeholder="Sessions, files, code…"
              role="combobox"
              aria-expanded="false"
              aria-busy="true"
              aria-label="Sessions, files, code…"
              defaultValue={initial.text}
              onFocus={() => {
                initial.focused = true;
              }}
              onCompositionEnd={(e) => {
                initial.compositionEnd = e.timeStamp;
              }}
              onChange={(e) => {
                initial.text = e.target.value;
                initial.enter = false;
                initial.move = 0;
              }}
              onKeyDown={(e) => {
                if (initial.enter || isImeKeyEvent(e, false, initial.compositionEnd)) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  initial.move += e.key === "ArrowDown" ? 1 : -1;
                } else if (e.key === "Enter") initial.enter = true;
              }}
            />
            {props.onWorkspaces && (
              <button
                type="button"
                className="palette-close"
                aria-label="Close palette"
                title="Close palette"
                onClick={props.onClose}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        }
        error={(retry) => (
          <div className="palette-input">
            <button className="btn-secondary" onClick={retry}>
              Retry loading search
            </button>
            {props.onWorkspaces && (
              <button className="btn-ghost" onClick={props.onWorkspaces}>
                Workspaces
              </button>
            )}
            <button className="btn-ghost" onClick={props.onClose}>
              Cancel
            </button>
          </div>
        )}
      />
    </DialogFrame>
  );
}
