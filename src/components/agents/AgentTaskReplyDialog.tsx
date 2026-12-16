/**
 * AgentTaskReplyDialog — answers an A2A task that waits for input or authorization.
 *
 * The dialog is the agent's question and one answer field: the agent's icon and its
 * message above, the field below. The send button is inside a text answer's field, and beside a
 * credential's, which has an eye button to read what was pasted (hidden again for each question).
 * The state and the task id are read out to a screen reader only. On an auth-required task the
 * field is masked, because the answer is a credential, and a visible required label names the
 * field. The answer lives only in this component's state: it is never logged, stored or put in
 * a toast.
 *
 * While a send is in flight the controls stay focusable: the fields are read-only and the send
 * button is aria-disabled, so focus is not thrown to the page when the request starts.
 *
 * - Sent, and the agent asks for more (input or authorization) on the same task: the row takes the
 *   new state, the dialog stays open and shows the new question below the earlier ones, with the
 *   field empty, masked or not by the state the reply names, and focus back on it. The success
 *   toast waits until the dialog closes.
 * - Sent, and the reply is about another task: nothing changes and the dialog stays on its question.
 * - Sent: the row takes the state the agent's reply names, and the dialog closes.
 * - Sent, but the reply names a failed, rejected or cancelled task: the row takes that state and
 *   the dialog stays open with the agent's explanation as the error, with no success toast. The
 *   explanation is left out on an auth-required task, since it can repeat the credential.
 * - 409: the task finished first. The row takes the state the gateway holds now, and the dialog closes.
 * - Any other failure: the dialog stays open with the answer in the field.
 * - No answer in time: the task is read again, since the agent may have taken the answer, and the
 *   dialog stays open with a warning unless the task has moved on.
 *
 * The dialog can be closed at any time. Closing during a send abandons the request and reads the
 * task again for the row.
 */

import { ArrowUpIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { toast } from "sonner";

import { agentsApi } from "@/api/agents";
import { ApiError } from "@/api/client";
import { AgentIcon } from "@/components/icons/AgentIcon";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loading } from "@/components/ui/loading";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { AgentTask } from "@/types/agentTask";
import { extractApiErrorDetail } from "@/utils/errors";

import {
  agentTaskMessage,
  isAuthRequiredTask,
  isAwaitingCaller,
  taskAfterReply,
} from "./agentTaskStatus";
import { interpretTestResult } from "./agentTestOutcome";

/** A question the agent asked, and whether the answer to it is a credential. */
interface Turn {
  question: string;
  masked: boolean;
}

/** The gateway refuses a longer message. */
const MAX_ANSWER_LENGTH = 65536;

/** How long the answer may take: the agent has to work on it before the route replies. */
const SEND_TIMEOUT_MS = 60_000;
/** How long reading the task again may take. */
const READ_TIMEOUT_MS = 10_000;

/** An abort signal that fires after `ms`, and tells whether it was the clock that fired it. */
function deadline(ms: number) {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, ms);
  return {
    controller,
    expired: () => expired,
    clear: () => clearTimeout(timer),
  };
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

interface AgentTaskReplyDialogProps {
  agentId: string;
  /** The task being answered. The dialog is open while this is set. */
  task: AgentTask | null;
  onClose: () => void;
  /** The task as it stands after the answer, or after the gateway reported it finished. */
  onTaskChange: (task: AgentTask) => void;
  /** Redirect focus when the dialog closes, for a row that is gone. */
  onCloseAutoFocus?: (event: Event) => void;
}

export function AgentTaskReplyDialog({
  agentId,
  task,
  onClose,
  onTaskChange,
  onCloseAutoFocus,
}: AgentTaskReplyDialogProps) {
  return (
    <Dialog
      open={task !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        {/* Keyed on the task, so a new task starts with an empty answer and no error. */}
        {task && (
          <ReplyForm
            key={task.id}
            agentId={agentId}
            task={task}
            onClose={onClose}
            onTaskChange={onTaskChange}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

interface ReplyFormProps {
  agentId: string;
  task: AgentTask;
  onClose: () => void;
  onTaskChange: (task: AgentTask) => void;
}

function ReplyForm({ agentId, task, onClose, onTaskChange }: ReplyFormProps) {
  const intl = useIntl();
  const [answer, setAnswer] = useState("");
  // Whether the credential is readable on screen. It is hidden again for each question.
  const [revealed, setRevealed] = useState(false);
  // The questions already answered, and the one the field answers now.
  const [history, setHistory] = useState<Turn[]>([]);
  const [current, setCurrent] = useState<Turn>(() => ({
    question: agentTaskMessage(task),
    masked: isAuthRequiredTask(task),
  }));
  const questionsRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  // The send in flight, so closing the dialog can abandon it.
  const sending = useRef<ReturnType<typeof deadline> | null>(null);
  const fieldId = useId();

  const isMasked = current.masked;
  const stateLabel = (state: string) =>
    intl.formatMessage({ id: `agents.details.tasks.state.${state}` });
  // The answer never reached the agent.
  const failed = () => intl.formatMessage({ id: "agents.details.tasks.reply.error" });
  // The agent got the answer and the failure is its own.
  const agentError = () => intl.formatMessage({ id: "agents.details.tasks.reply.agentError" });

  // The task as the gateway holds it now, for the row. Null when it cannot be read in time.
  const readCurrent = async (): Promise<AgentTask | null> => {
    const read = deadline(READ_TIMEOUT_MS);
    try {
      const current = await agentsApi.getTask(agentId, task.id, read.controller.signal);
      onTaskChange(current);
      return current;
    } catch {
      return null;
    } finally {
      read.clear();
    }
  };
  const readCurrentRef = useRef(readCurrent);
  readCurrentRef.current = readCurrent;

  // Closing mid-send abandons the request. The agent may already have the answer, so the row is
  // read again rather than left as it was.
  useEffect(
    () => () => {
      if (!sending.current) return;
      sending.current.clear();
      sending.current.controller.abort();
      sending.current = null;
      void readCurrentRef.current();
    },
    [],
  );

  // Each new question scrolls into view, so the latest one is never below the fold.
  useEffect(() => {
    const list = questionsRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [history.length]);

  // Each new question puts the cursor back in the field.
  useEffect(() => {
    if (history.length > 0 && !isSending) fieldRef.current?.focus();
  }, [history.length, isSending]);

  // The task finished before the answer arrived: show where it stands now.
  const handleFinished = async () => {
    const current = await readCurrent();
    toast.info(
      current
        ? intl.formatMessage(
            { id: "agents.details.tasks.reply.finished" },
            { state: stateLabel(current.status.state) },
          )
        : intl.formatMessage({ id: "agents.details.tasks.reply.finishedUnknown" }),
    );
    onClose();
  };

  // No answer in time. The agent may have taken it, so read the task before the user tries again.
  const handleTimedOut = async () => {
    const current = await readCurrent();
    if (current && !isAwaitingCaller(current)) {
      toast.info(
        intl.formatMessage(
          { id: "agents.details.tasks.reply.movedOn" },
          { state: stateLabel(current.status.state) },
        ),
      );
      onClose();
      return;
    }
    setError(intl.formatMessage({ id: "agents.details.tasks.reply.timedOut" }));
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (isSending || !answer.trim()) return;
    const send = deadline(SEND_TIMEOUT_MS);
    sending.current = send;
    setIsSending(true);
    setError(null);
    try {
      const reply = await agentsApi.replyToTask(agentId, task.id, answer, send.controller.signal);
      send.clear();
      sending.current = null;
      // HTTP 200 does not mean the agent took the answer: its own error rides in the reply.
      const outcome = interpretTestResult(reply);
      if (outcome.kind === "failure") {
        // A task the reply names failed or was refused: the row shows where it ended up.
        if (outcome.task) onTaskChange(taskAfterReply(task, reply));
        setError((!isMasked && outcome.message) || agentError());
        return;
      }
      if (outcome.kind !== "empty" && outcome.task?.id && outcome.task.id !== task.id) {
        // Not an answer for this task: it stays as it was, and so does the dialog.
        setError(failed());
        return;
      }
      onTaskChange(taskAfterReply(task, reply));
      if (outcome.kind === "waiting") {
        // The agent needs more. After a credential, a question that repeats it is not shown.
        const echoed = isMasked && !!outcome.text?.includes(answer.trim());
        const asked = outcome.text && !echoed ? outcome.text : "";
        setHistory((turns) => [...turns, current]);
        setCurrent({ question: asked, masked: outcome.waitingFor === "auth" });
        setAnswer("");
        setRevealed(false);
        return;
      }
      toast.success(intl.formatMessage({ id: "agents.details.tasks.reply.success" }));
      onClose();
    } catch (err) {
      send.clear();
      sending.current = null;
      if (err instanceof ApiError && err.status === 409) {
        await handleFinished();
        return;
      }
      if (isAbort(err)) {
        // Closed by the user, who has left the dialog; only the clock leaves something to show.
        if (send.expired()) await handleTimedOut();
        return;
      }
      setError((err instanceof ApiError && extractApiErrorDetail(err.body)) || failed());
    } finally {
      setIsSending(false);
    }
  };

  const fieldLabel = intl.formatMessage({
    id: isMasked ? "agents.details.tasks.reply.answerSecret" : "agents.details.tasks.reply.answer",
  });
  const placeholder = intl.formatMessage({
    id: isMasked
      ? "agents.details.tasks.reply.placeholderSecret"
      : "agents.details.tasks.reply.placeholder",
  });
  const sendLabel = intl.formatMessage({
    id: isSending ? "agents.details.tasks.reply.sending" : "agents.details.tasks.reply.send",
  });
  const canSend = !isSending && answer.trim() !== "";

  // Enter sends and Shift+Enter starts a new line, as in a chat.
  const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  };

  return (
    <form onSubmit={submit} className="contents">
      <DialogHeader>
        <DialogTitle>{intl.formatMessage({ id: "agents.details.tasks.reply.title" })}</DialogTitle>
        <DialogDescription className="sr-only">
          {intl.formatMessage({ id: "agents.details.tasks.reply.stateLabel" })}:{" "}
          <span>{stateLabel(isMasked ? "auth-required" : "input-required")}</span>,{" "}
          {intl.formatMessage({ id: "agents.details.tasks.taskId" }, { id: task.id })}
        </DialogDescription>
      </DialogHeader>

      {/* The questions, oldest first. The live region announces each one as it is added. */}
      <div
        ref={questionsRef}
        aria-live="polite"
        className="scrollbar-thin flex max-h-[40vh] flex-col gap-3 overflow-y-auto"
      >
        {[...history, current].map((turn, index) => (
          <div key={index} className="flex flex-col gap-2">
            <div className="flex items-start gap-2">
              <div className="flex size-5 shrink-0 items-center justify-center rounded bg-agent-icon-bg">
                <AgentIcon className="size-3.5 text-black" aria-hidden="true" />
              </div>
              <p className="text-sm whitespace-pre-wrap text-foreground">
                <span className="sr-only">
                  {intl.formatMessage({ id: "agents.details.tasks.reply.agentMessage" })}:{" "}
                </span>
                {turn.question || intl.formatMessage({ id: "agents.details.tasks.noMessage" })}
              </p>
            </div>
            {index < history.length && (
              <span className="ml-7 w-fit rounded-sm bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
                {intl.formatMessage({
                  id: turn.masked
                    ? "agents.details.tasks.reply.credentialSent"
                    : "agents.details.tasks.reply.answerSent",
                })}
              </span>
            )}
          </div>
        ))}
      </div>

      {isMasked && (
        <Label htmlFor={fieldId}>
          {fieldLabel}
          <span aria-hidden="true" className="text-destructive">
            {" "}
            *
          </span>
          <span className="sr-only"> {intl.formatMessage({ id: "common.field.required" })}</span>
        </Label>
      )}

      <div className={cn(isMasked ? "flex items-center gap-4" : "relative")}>
        {isMasked ? (
          <div className="relative flex-1">
            <Input
              ref={fieldRef}
              id={fieldId}
              type={revealed ? "text" : "password"}
              required
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              maxLength={MAX_ANSWER_LENGTH}
              autoComplete="new-password"
              spellCheck={false}
              readOnly={isSending}
              placeholder={placeholder}
              className="pr-10 focus-visible:ring-1 focus-visible:ring-ring"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => setRevealed((value) => !value)}
              aria-pressed={revealed}
              aria-label={intl.formatMessage({
                id: revealed
                  ? "agents.details.tasks.reply.hideSecret"
                  : "agents.details.tasks.reply.showSecret",
              })}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground"
            >
              {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
            </Button>
          </div>
        ) : (
          <Textarea
            ref={fieldRef}
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={sendOnEnter}
            maxLength={MAX_ANSWER_LENGTH}
            readOnly={isSending}
            aria-label={fieldLabel}
            placeholder={placeholder}
            className="min-h-[76px] resize-none pr-11 focus-visible:ring-1 focus-visible:ring-offset-0"
          />
        )}
        <Button
          type="submit"
          size="icon-xs"
          aria-disabled={!canSend}
          onClick={(event) => {
            if (!canSend) event.preventDefault();
          }}
          aria-busy={isSending}
          aria-label={sendLabel}
          className={cn("rounded-md", !isMasked && "absolute right-2 bottom-2")}
        >
          {isSending ? <Loading variant="inline" /> : <ArrowUpIcon aria-hidden />}
        </Button>
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
