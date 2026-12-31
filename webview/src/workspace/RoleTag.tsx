import { useWorkspaceT } from "../ui/i18n/workspace";
import { reviewTagLabel, type ProjectLink, type Workspace } from "../domain/client";

const GIRL =
  "M15 60 Q22 54 16 49 Q11 46 10 40 Q9 51 2 52 C4 45 0 33 11 33 Q13 28 18 26 Q17 18 23 18 Q26 18 29 21 Q21 19 22 24 C30 24 34 27 37 32 L34 32 Q35 35 39 36 Q41 37 38 39 C39 45 37 47 32 48 L31 60 Z";
const ROLES = [
  ["isolated", "roleIsolatedTitle", "translate(13 3)scale(.84)"],
  ["unreported", "roleUnreportedTitle", undefined],
  ["isolated-unreported", "roleIsolatedUnreportedTitle", "translate(7 8)scale(.76)"],
] as const;

// A project session's role beside its name: the lead text tag (omitted when
// `name` already says "lead"), or a monochrome icon for isolated / unreported
// workers. Normal reporting workers stay quiet.
export function RoleTag({ link, name }: { link?: ProjectLink; name?: string }) {
  const tr = useWorkspaceT();
  if (link?.role === "lead") {
    return name && /\blead\b/i.test(name) ? null : (
      <span className="task-role-tag">{tr("roleLead")}</span>
    );
  }
  const isolated = !!link?.isolated;
  const unreported = !!link?.unreported;
  if (!isolated && !unreported) return null;
  const [kind, labelKey, girlTransform] = ROLES[isolated && unreported ? 2 : isolated ? 0 : 1];
  const label = tr(labelKey);
  return (
    <span
      className={`task-role-tag task-role-icon task-role-${kind}`}
      role="img"
      aria-label={label}
      title={label}
    >
      <svg viewBox="0 0 64 64" fill="currentColor" strokeLinecap="round" aria-hidden="true">
        <path transform={girlTransform} opacity={0.66} d={GIRL} />
        {isolated && (
          <g fill="none" stroke="currentColor" strokeWidth={4.6}>
            {unreported ? <path d="M32 13A23 23 0 1 0 47 39" /> : <circle cx={32} cy={33} r={26} />}
            {!unreported && <path d="M16 21A19 19 0 0 1 27 13" strokeWidth={3.6} opacity={0.82} />}
          </g>
        )}
        {unreported && (
          <g transform={isolated ? "translate(2 -3)scale(.96)" : undefined}>
            <path d="M46 15.5L56 9V24.5ZM39 20.5H42.5L51.5 31.5L56 35V37L44.5 29H39Z" />
            <path d="M40 10L59 35" stroke="currentColor" strokeWidth={5} />
          </g>
        )}
      </svg>
    </span>
  );
}

export function ReviewTag({ session }: { session: Workspace }) {
  const tr = useWorkspaceT();
  const title = reviewTagLabel(session);
  if (!title) return null;
  const status = session.reviewStatus;
  return (
    <span className="review-tag clip" title={status ? title : tr("leadReview")}>
      {status
        ? status.round
          ? tr("reviewRound", { round: status.round, max: status.maxRounds })
          : tr("reviewLabel")
        : tr("leadReview")}
    </span>
  );
}
