import assert from "node:assert/strict";
import { test } from "node:test";
import { auditUiContractsSource } from "./ui-contracts.ts";

const audit = (jsx: string) =>
  auditUiContractsSource(
    "webview/src/test/Fixture.tsx",
    `export function F() { return (${jsx}); }`,
  );

void test("accepts compliant icon-only buttons with both aria-label and title", () => {
  assert.deepEqual(
    audit(`
      <>
        <button type="button" className="side-panel-btn" aria-label="Close" title="Close">
          <Icon name="close" />
        </button>
        <button type="button" className="panel-btn ap-icon-action" aria-label="Stop" title="Stop turn">
          <Icon name="stop" />
        </button>
        <a className="fp-btn icon-btn" href="#raw" aria-label="Open raw" title="Open raw file">
          <Icon name="external" />
        </a>
        <PanelButton aria-label="Refresh" title="Refresh" onClick={() => {}}>
          <Icon name="refresh" />
        </PanelButton>
        <button type="button" className="sidebar-debug" aria-label="Debug" title="Debug">
          <Icon name="debug" />
          <span className="sidebar-debug-dot" aria-hidden="true" />
        </button>
      </>
    `),
    [],
  );
});

void test("requires explicit quiet geometry for glyph-only inline and file actions", () => {
  const hits = audit(`
    <>
      <button className="btn-inline" aria-label="Go" title="Go"><Icon name="arrowRight" /></button>
      <a className="fp-btn" href="#raw" aria-label="Open raw" title="Open raw file"><Icon name="external" /></a>
      <button className="btn-inline btn-quiet" aria-label="Details" title="Details">
        <Icon name="info" /><Icon name="chevronDown" />
      </button>
    </>
  `);
  assert.deepEqual(
    hits.map((hit) => hit.rule),
    ["icon-button-class", "icon-button-class"],
  );
});

void test("rejects bare text inside icon-only button classes", () => {
  const hits = audit(`
    <>
      <button type="button" className="side-panel-btn" aria-label="Refresh" title="Refresh">
        Refresh
      </button>
      <button type="button" className={\`panel-btn ap-icon-action\`} aria-label="Stop" title="Stop">
        <span>Stop</span>
      </button>
      <button type="button" className="btn-quote" aria-label="Quote" title="Quote">
        {"Quote"}
      </button>
      <button type="button" className="btn-quote" aria-label="Quote" title="Quote">
        {label}
      </button>
      <button type="button" className="btn-quote" aria-label="Quote" title="Quote">
        <Icon name="quote" />{label}
      </button>
      <button type="button" className="btn-inline icon-btn" aria-label="Quote" title="Quote">
        <Icon name="quote" />{label}
      </button>
    </>
  `);
  assert.equal(hits.length, 6);
  assert.ok(hits.every((v) => v.rule === "icon-class-bare-text"));
});

void test("rejects disallowed Unicode UI glyphs inside button and control labels", () => {
  const hits = audit(`
    <>
      <button type="button" aria-label="Quote" title="Quote">↩</button>
      <button type="button" aria-label="More" title="More">⋯</button>
      <button type="button" aria-label="Dismiss" title="Dismiss">×</button>
      <button type="button" aria-label="Back" title="Back">‹</button>
      <button type="button" aria-label="Jump" title="Jump">↳</button>
      <button type="button" aria-label="Confirm" title="Confirm">✓</button>
      <button type="button">Move to ▾</button>
      <button type="button" aria-label="Zoom out" title="Zoom out">−</button>
      <PanelButton>← Back to browser</PanelButton>
      <button type="button" role="treeitem"><span>›</span>Folder</button>
      <button type="button" className="panel-btn">{"← " + label}</button>
    </>
  `);
  const glyphHits = hits.filter((v) => v.rule === "control-unicode-glyph");
  assert.equal(glyphHits.length, 11);
});

void test("allows genuine prose, data, tooltips, and numeric notation without false positives", () => {
  assert.deepEqual(
    audit(`
      <div>
        <span>1920 × 1080 · 2 MB → 500 KB</span>
        <span>← / → · click bar</span>
        <span>Cleared 3×</span>
        <p>Notes › Architecture</p>
        <button type="button" className="panel-btn" title="old.ts → new.ts">
          <Icon name="arrowLeft" />
          <span>Back to browser</span>
        </button>
        <button type="button" className="panel-btn">1920 × 1080</button>
        <button type="button" className="panel-btn">Cleared 2×</button>
        <button type="button" className="panel-btn">UTC−5</button>
        <button type="button" className="panel-btn">Loading…</button>
        <button type="button" className="panel-btn">1–10 of 20</button>
      </div>
    `),
    [],
  );
});

void test("rejects icon-only buttons and action links missing aria-label or title", () => {
  const hits = audit(`
    <>
      <button type="button" className="side-panel-btn" aria-label="Close">
        <Icon name="close" />
      </button>
      <button type="button" className="side-panel-btn" title="Close">
        <Icon name="close" />
      </button>
      <button type="button">
        <Icon name="refresh" />
      </button>
      <a className="fp-btn icon-btn" href="#download" aria-label="Download">
        <Icon name="download" />
      </a>
      <PanelButton onClick={() => {}}>
        <Icon name="refresh" />
      </PanelButton>
    </>
  `);
  assert.equal(hits.length, 5);
  assert.equal(hits[0].rule, "icon-button-metadata");
  assert.match(hits[0].message, /missing title/);
  assert.match(hits[1].message, /missing aria-label/);
  assert.match(hits[2].message, /missing aria-label and title/);
  assert.match(hits[3].message, /missing title/);
  assert.match(hits[4].message, /missing aria-label and title/);
});

void test("does not require aria-label or title on icon+text buttons", () => {
  assert.deepEqual(
    audit(`
      <>
        <button type="button" className="panel-btn">
          <Icon name="plus" />
          <span>Agent</span>
        </button>
        <button type="button" className="btn-inline">
          <Icon name="quote" />
          Quote all
        </button>
      </>
    `),
    [],
  );
});
