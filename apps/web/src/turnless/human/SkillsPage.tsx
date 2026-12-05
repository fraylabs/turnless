import { SkillsPanel } from "../../components/settings/SkillsPanel";
import { TurnlessPage } from "./TurnlessPage";

/** Skills as its own page: what Codex and Claude report, the library, and the roles. */
export function SkillsPage() {
  return (
    <TurnlessPage title="Skills" wide>
      <SkillsPanel />
    </TurnlessPage>
  );
}
