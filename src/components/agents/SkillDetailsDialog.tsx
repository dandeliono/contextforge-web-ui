import { useId } from "react";
import { useIntl } from "react-intl";
import { AgentIcon } from "@/components/icons/AgentIcon";
import { CardTag } from "@/components/ui/card-tag";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { AgentSkillDetail } from "./agentSkills";

interface SkillDetailsDialogProps {
  /** The skill to show; the dialog is closed while this is null. */
  skill: AgentSkillDetail | null;
  onOpenChange: (open: boolean) => void;
}

/** Read-only view of one agent skill: its description, tags and example prompts. */
export function SkillDetailsDialog({ skill, onOpenChange }: SkillDetailsDialogProps) {
  const intl = useIntl();
  const tagsHeadingId = useId();
  const examplesHeadingId = useId();

  return (
    <Dialog open={skill !== null} onOpenChange={onOpenChange}>
      {skill && (
        <DialogContent>
          <DialogHeader>
            <div className="flex items-center gap-2 pr-6">
              <span className="flex size-6 shrink-0 items-center justify-center rounded bg-agent-icon-bg">
                <AgentIcon className="size-4 text-black" aria-hidden="true" />
              </span>
              <DialogTitle className="text-sm font-medium">{skill.name}</DialogTitle>
            </div>
            <DialogDescription>
              {skill.description ||
                intl.formatMessage({ id: "agents.skills.details.noDescription" })}
            </DialogDescription>
          </DialogHeader>

          {skill.tags.length > 0 && (
            <section aria-labelledby={tagsHeadingId}>
              <h3 id={tagsHeadingId} className="mb-2 text-xs">
                {intl.formatMessage({ id: "agents.skills.details.tags" })}
              </h3>
              <ul className="flex flex-wrap gap-2">
                {skill.tags.map((tag, index) => (
                  <li key={`${tag}-${index}`}>
                    <CardTag variant="neutral">{tag}</CardTag>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {skill.examples.length > 0 && (
            <section aria-labelledby={examplesHeadingId}>
              <h3 id={examplesHeadingId} className="mb-2 text-xs">
                {intl.formatMessage({ id: "agents.skills.details.examples" })}
              </h3>
              <ul className="space-y-2.5">
                {skill.examples.map((example, index) => (
                  <li
                    key={`${example}-${index}`}
                    className="rounded-[3px] bg-muted p-1 text-[10px] font-medium leading-[14px] text-muted-foreground"
                  >
                    {example}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}
