import { beforeEach, describe, it, expect, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
import userEvent from "@testing-library/user-event";
import { screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { server } from "@/test/mocks/server";
import { renderWithProviders } from "@/test/test-utils";
import type { AgentTask } from "@/types/agentTask";
import { AgentTasksTab } from "./AgentTasksTab";

const task = (id: string, state: AgentTask["status"]["state"], extra: Partial<AgentTask> = {}) =>
  ({ id, status: { state }, ...extra }) as AgentTask;

const TASKS_URL = "/api/v1/a2a/agent-1/tasks";

/** Answers like the gateway: only the tasks in the `state` asked for, when one is. */
const serveTasks = (tasks: AgentTask[]) =>
  http.get(TASKS_URL, ({ request }) => {
    const state = new URL(request.url).searchParams.get("state");
    return HttpResponse.json({
      tasks: state ? tasks.filter((t) => t.status.state === state) : tasks,
      nextPageToken: "",
    });
  });

describe("AgentTasksTab", () => {
  it("lists tasks with their state and offers Dismiss only on tasks the agent waits on, and Reply on tasks that wait for the caller", async () => {
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({
          tasks: [
            task("t1", "working"),
            task("t2", "input-required", {
              status: { state: "input-required", message: { parts: [{ text: "Which repo?" }] } },
            }),
            task("t3", "completed", { metadata: { severity: "success" } }),
            task("t4", "failed", { metadata: { severity: "error" } }),
            task("t5", "canceled"),
            task("t6", "rejected"),
            task("t7", "auth-required"),
          ],
          nextPageToken: "",
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);

    expect(await screen.findByText("Input required", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByText("Which repo?")).toBeInTheDocument();
    expect(screen.getByText("Task running", { selector: "p" })).toBeInTheDocument();
    // input-required and auth-required only: cancel never reaches the agent, so a running
    // task gets no Dismiss.
    expect(screen.getAllByRole("button", { name: /^Dismiss/ })).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: /^Dismiss.*Task running/ }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Reply/ })).toHaveLength(2);
    screen
      .getAllByRole("button", { name: /^Reply/ })
      .forEach((button) => expect(button).toBeEnabled());
  });

  it("shows how long a finished task ran, and nothing for one still running", async () => {
    const times = (createdAt: string, completedAt?: string) => ({
      metadata: { createdAt, ...(completedAt ? { completedAt } : {}) },
    });
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({
          tasks: [
            task("t1", "completed", times("2026-01-15T12:00:00Z", "2026-01-15T12:00:38Z")),
            task("t2", "failed", times("2026-01-15T12:00:00Z", "2026-01-15T12:01:35Z")),
            task("t3", "working", times("2026-01-15T12:00:00Z")),
          ],
          nextPageToken: "",
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);

    expect(await screen.findByText("38s")).toBeInTheDocument();
    expect(screen.getByText("1m 35s")).toBeInTheDocument();
    const running = screen.getByText("Task running", { selector: "p" }).closest("li");
    expect(running?.textContent).not.toMatch(/\d+s/);
  });

  it("keeps input-required tasks under Require input and auth-required ones under Warnings", async () => {
    server.use(
      serveTasks([
        task("t1", "working"),
        task("t2", "input-required"),
        task("t3", "auth-required"),
      ]),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task running", { selector: "p" });
    await userEvent.click(screen.getByRole("tab", { name: /Require input/ }));
    expect(screen.getByText("Input required", { selector: "p" })).toBeInTheDocument();
    expect(screen.queryByText("Sign-in required", { selector: "p" })).not.toBeInTheDocument();
    expect(screen.queryByText("Task running", { selector: "p" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: /Warnings/ }));
    expect(screen.getByText("Sign-in required", { selector: "p" })).toBeInTheDocument();
    expect(screen.queryByText("Input required", { selector: "p" })).not.toBeInTheDocument();
  });

  it("reads an A2A 1.0 agent's TASK_STATE_ spelling as the state it means", async () => {
    server.use(
      serveTasks([
        { id: "t1", status: { state: "TASK_STATE_INPUT_REQUIRED" } },
        { id: "t2", status: { state: "TASK_STATE_COMPLETED" } },
      ] as unknown as AgentTask[]),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);

    expect(await screen.findByText("Input required", { selector: "p" })).toBeInTheDocument();
    // The completed task is finished, so it has no Dismiss.
    expect(screen.getAllByRole("button", { name: /^Dismiss/ })).toHaveLength(1);
  });

  it("shows no count on a tab, and says so when no loaded task matches while more pages remain", async () => {
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({ tasks: [task("t1", "working")], nextPageToken: "next" }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task running", { selector: "p" });
    // A count of the pages read so far would mislead, so the tab shows none.
    expect(screen.getByRole("tab", { name: "Errors" })).toBeInTheDocument();

    await userEvent.type(screen.getByRole("searchbox"), "zzz");
    expect(await screen.findByText(/Load more to look further/)).toBeInTheDocument();
  });

  it("offers Reply on input-required and auth-required tasks, and renders no Reply on any other state", async () => {
    server.use(
      serveTasks([
        task("t1", "submitted"),
        task("t2", "working"),
        task("t3", "input-required"),
        task("t4", "auth-required"),
        task("t5", "completed"),
        task("t6", "canceled"),
        task("t7", "failed"),
        task("t8", "rejected"),
      ]),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Input required", { selector: "p" });
    const replies = screen.getAllByRole("button", { name: /^Reply/ });
    expect(replies).toHaveLength(2);
    replies.forEach((button) => expect(button).toBeEnabled());
  });

  it("lets a severity the response gives decide between Errors and Warnings", async () => {
    server.use(
      serveTasks([
        task("t1", "rejected", { metadata: { severity: "warning" } }),
        task("t2", "failed"),
      ]),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task rejected", { selector: "p" });
    await userEvent.click(screen.getByRole("tab", { name: /Errors/ }));
    await screen.findByText("Task failed", { selector: "p" });
    expect(screen.queryByText("Task rejected", { selector: "p" })).not.toBeInTheDocument();
  });

  it("asks the gateway for a filter's states, so it finds tasks on pages not loaded yet", async () => {
    const seen: Array<string | null> = [];
    server.use(
      http.get(TASKS_URL, ({ request }) => {
        const state = new URL(request.url).searchParams.get("state");
        seen.push(state);
        // The task that needs input is only on a later page of the unfiltered list.
        return HttpResponse.json({
          tasks:
            state === "input-required" ? [task("t9", "input-required")] : [task("t1", "working")],
          nextPageToken: state ? "" : "more",
        });
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task running", { selector: "p" });
    await userEvent.click(screen.getByRole("tab", { name: /Require input/ }));
    await screen.findByText("Input required", { selector: "p" });
    expect(seen).toContain("input-required");
    expect(screen.queryByText("Task running", { selector: "p" })).not.toBeInTheDocument();
  });

  it("reads failed and rejected tasks from the gateway for Errors and merges them", async () => {
    const seen: Array<string | null> = [];
    server.use(
      http.get(TASKS_URL, ({ request }) => {
        const state = new URL(request.url).searchParams.get("state");
        seen.push(state);
        return HttpResponse.json({
          tasks:
            state === "failed"
              ? [task("t1", "failed")]
              : state === "rejected"
                ? [task("t2", "rejected")]
                : [task("t3", "working")],
          nextPageToken: "",
        });
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task running", { selector: "p" });
    await userEvent.click(screen.getByRole("tab", { name: /Errors/ }));
    await screen.findByText("Task failed", { selector: "p" });
    expect(screen.getByText("Task rejected", { selector: "p" })).toBeInTheDocument();
    expect(seen).toEqual(expect.arrayContaining(["failed", "rejected"]));
  });

  it("keeps the toolbar, and the filter's focus, while the list reloads", async () => {
    server.use(serveTasks([task("t1", "working"), task("t2", "input-required")]));
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task running", { selector: "p" });
    const search = screen.getByRole("searchbox");
    const waiting = screen.getByRole("tab", { name: /Require input/ });

    await userEvent.click(waiting);
    await screen.findByText("Input required", { selector: "p" });
    expect(screen.getByRole("searchbox")).toBe(search);
    expect(waiting).toHaveFocus();
  });

  it("gives every task's Dismiss button its own name, and puts each tab's results in a panel", async () => {
    server.use(serveTasks([task("a1", "input-required"), task("b2", "input-required")]));
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    expect(await screen.findByRole("button", { name: /^Dismiss.*Task a1/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Dismiss.*Task b2/ })).toBeInTheDocument();
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/All tasks/);
  });

  it("returns focus to the list when the dismissed task's button is gone", async () => {
    server.use(
      serveTasks([task("t1", "input-required"), task("t2", "working")]),
      http.post(`${TASKS_URL}/t1/cancel`, () => HttpResponse.json(task("t1", "canceled"))),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await userEvent.click(await screen.findByRole("button", { name: /^Dismiss.*Task t1/ }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Dismiss task" }));
    await screen.findByText("Task canceled", { selector: "p" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body).not.toHaveFocus();
  });

  it("loads more with nextPageToken as pageToken and stops on an empty one", async () => {
    const seen: Array<string | null> = [];
    server.use(
      http.get(TASKS_URL, ({ request }) => {
        const token = new URL(request.url).searchParams.get("pageToken");
        seen.push(token);
        return token
          ? HttpResponse.json({ tasks: [task("t2", "completed")], nextPageToken: "" })
          : HttpResponse.json({ tasks: [task("t1", "working")], nextPageToken: "abc" });
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await userEvent.click(await screen.findByRole("button", { name: "Load more tasks" }));
    await screen.findByText("Task completed", { selector: "p" });
    expect(screen.getByText("Task running", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByText("Showing 2 tasks")).toBeInTheDocument();
    expect(seen).toEqual([null, "abc"]);
    expect(screen.queryByRole("button", { name: "Load more tasks" })).not.toBeInTheDocument();
  });

  it("reads a fixed page size, with no control to change it", async () => {
    const sizes: Array<string | null> = [];
    server.use(
      http.get(TASKS_URL, ({ request }) => {
        sizes.push(new URL(request.url).searchParams.get("pageSize"));
        return HttpResponse.json({ tasks: [task("t1", "working")], nextPageToken: "" });
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await screen.findByText("Task running", { selector: "p" });
    expect(sizes).toEqual(["25"]);
    expect(screen.queryByLabelText("Per page:")).not.toBeInTheDocument();
  });

  it("counts the rows the filter leaves, not every row read", async () => {
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({
          tasks: [task("t1", "working"), task("t2", "failed"), task("t3", "completed")],
          nextPageToken: "",
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    expect(await screen.findByText("Showing 3 tasks")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Errors/ }));
    expect(screen.getByText("Showing 1 task")).toBeInTheDocument();
  });

  it("cancels a task after confirming, and says the agent continues", async () => {
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({ tasks: [task("t1", "input-required")], nextPageToken: "" }),
      ),
      http.post(`${TASKS_URL}/t1/cancel`, () => HttpResponse.json(task("t1", "canceled"))),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await userEvent.click(await screen.findByRole("button", { name: /^Dismiss/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/The agent receives no notice/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Dismiss task" }));
    await screen.findByText("Task canceled", { selector: "p" });
    expect(screen.queryByRole("button", { name: /^Dismiss/ })).not.toBeInTheDocument();
    expect(toast.success).toHaveBeenCalled();
  });

  it("does not show a task as canceled when the response returns another state", async () => {
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({ tasks: [task("t1", "input-required")], nextPageToken: "" }),
      ),
      http.post(`${TASKS_URL}/t1/cancel`, () =>
        HttpResponse.json(task("t1", "completed", { metadata: { severity: "success" } })),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    await userEvent.click(await screen.findByRole("button", { name: /^Dismiss/ }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Dismiss task" }));
    await screen.findByText("Task completed", { selector: "p" });
    expect(screen.queryByText("Task canceled", { selector: "p" })).not.toBeInTheDocument();
    await waitFor(() => expect(toast.info).toHaveBeenCalled());
  });

  it("hides cancel without permission, and shows the empty state", async () => {
    server.use(
      http.get(TASKS_URL, () =>
        HttpResponse.json({ tasks: [task("t1", "input-required")], nextPageToken: "" }),
      ),
    );
    const { unmount } = renderWithProviders(
      <AgentTasksTab agentId="agent-1" canCancel={false} canReply={false} />,
    );
    await screen.findByText("Input required", { selector: "p" });
    expect(screen.queryByRole("button", { name: /^Dismiss/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reply/ })).not.toBeInTheDocument();
    unmount();

    server.use(http.get(TASKS_URL, () => HttpResponse.json({ tasks: [], nextPageToken: "" })));
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    expect(await screen.findByText(/no tasks yet/)).toBeInTheDocument();
  });

  it("shows a permission message on 403", async () => {
    server.use(http.get(TASKS_URL, () => HttpResponse.json({ detail: "no" }, { status: 403 })));
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    expect(await screen.findByText(/permission/i)).toBeInTheDocument();
  });
});

describe("AgentTasksTab reply", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const MESSAGES_URL = (id: string) => `/api/v1/a2a/agent-1/tasks/${id}/messages`;

  const waiting = (id: string, state: "input-required" | "auth-required", text: string) =>
    task(id, state, { status: { state, message: { parts: [{ text }] } } });

  const openReply = async (name = /^Reply/) => {
    await userEvent.click(await screen.findByRole("button", { name }));
    return screen.findByRole("dialog");
  };

  it("shows the state, the agent's message and an answer field, and sends the answer", async () => {
    let sent: unknown;
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({
          result: {
            kind: "task",
            id: "t1",
            status: { state: "completed", message: { role: "agent", parts: [{ text: "Done." }] } },
          },
        });
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();

    expect(within(dialog).getByText("Input required")).toBeInTheDocument();
    expect(within(dialog).getByText("Which repo?")).toBeInTheDocument();
    const field = within(dialog).getByRole("textbox", { name: /Your answer/ });
    expect(field).not.toHaveAttribute("type", "password");
    expect(within(dialog).queryByText(/agent receives the value/)).not.toBeInTheDocument();
    // Not disabled, so it can hold focus; it just does nothing until there is an answer.
    expect(within(dialog).getByRole("button", { name: "Send answer" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    await userEvent.type(field, "mcp-context-forge");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent).toEqual({ text: "mcp-context-forge" });
    expect(toast.success).toHaveBeenCalledWith("Answer sent.");
    // The row follows the state in the reply, and a finished task offers no Reply.
    expect(await screen.findByText("Done.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reply/ })).not.toBeInTheDocument();
  });

  it("masks the answer on an auth-required task", async () => {
    server.use(serveTasks([waiting("t1", "auth-required", "Sign in to GitHub")]));
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();

    expect(within(dialog).getByText("Sign in to GitHub")).toBeInTheDocument();
    const field = within(dialog).getByLabelText(/^Credential/);
    expect(field).toHaveAttribute("type", "password");
    expect(within(dialog).queryByText(/agent receives the value/)).not.toBeInTheDocument();
  });

  it("treats a 409 as a finished task: the row takes the current state and the dialog closes", async () => {
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json(
          { detail: "Task 't1' is in terminal state 'completed'" },
          { status: 409 },
        ),
      ),
      http.get("/api/v1/a2a/agent-1/tasks/t1", () =>
        HttpResponse.json(task("t1", "completed", { metadata: { severity: "success" } })),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "late answer");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toast.info).toHaveBeenCalledWith(
      "The task finished before your answer was sent. State: Task completed.",
    );
    expect(await screen.findByText("Task completed", { selector: "p" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reply/ })).not.toBeInTheDocument();
  });

  it("shows the error detail and keeps the dialog open with the answer in the field", async () => {
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({ detail: "Agent unreachable" }, { status: 400 }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "my answer");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Agent unreachable");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox")).toHaveValue("my answer");
    expect(within(dialog).getByRole("button", { name: "Send answer" })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
  });

  it("keeps the dialog open when the agent reports an error in a 200 reply", async () => {
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32602, message: "Bad answer" },
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Bad answer");
    expect(toast.success).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("textbox")).toHaveValue("x");
  });

  it("never puts the answer in the console, in storage or in a toast", async () => {
    const secret = "s3cr3t-value-123"; // pragma: allowlist secret
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    server.use(
      serveTasks([waiting("t1", "auth-required", "Sign in")]),
      http.post(MESSAGES_URL("t1"), () => HttpResponse.json({ detail: "nope" }, { status: 400 })),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByLabelText(/^Credential/), secret);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
    await within(dialog).findByRole("alert");

    const logged = [log, error, warn]
      .flatMap((spy) => spy.mock.calls)
      .flat()
      .map(String)
      .join("\n");
    expect(logged).not.toContain(secret);
    const stored = [localStorage, sessionStorage]
      .map((area) => JSON.stringify(Object.entries(area)))
      .join("");
    expect(stored).not.toContain(secret);
    for (const method of [toast.success, toast.error, toast.info]) {
      expect(JSON.stringify((method as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(secret);
    }
    log.mockRestore();
    error.mockRestore();
    warn.mockRestore();
  });

  it("closes without sending on Close", async () => {
    let called = false;
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () => {
        called = true;
        return HttpResponse.json({});
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "draft");
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(called).toBe(false);
  });

  it("sends on Enter and keeps Shift+Enter for a new line", async () => {
    let sent: unknown;
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({
          result: { kind: "task", id: "t1", status: { state: "working" } },
        });
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(
      within(dialog).getByRole("textbox"),
      "one{Shift>}{Enter}{/Shift}two{Enter}",
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent).toEqual({ text: "one\ntwo" });
  });

  it("leaves the dialog closable while the answer is in flight, and reads the task again", async () => {
    let reads = 0;
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () => new Promise(() => {})),
      http.get("/api/v1/a2a/agent-1/tasks/t1", () => {
        reads += 1;
        return HttpResponse.json(task("t1", "working"));
      }),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "answer");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // The agent may have the answer, so the row follows the gateway rather than staying as it was.
    await waitFor(() => expect(reads).toBe(1));
    expect(await screen.findByText("Task running", { selector: "p" })).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("ignores a reply that is about another task", async () => {
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({
          result: { kind: "task", id: "t2", status: { state: "completed" } },
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    // Not an answer for this task: the dialog stays on its question and the row is as it was.
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The answer could not be sent.",
    );
    expect(within(dialog).getByText("Which repo?")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^Reply/ })).toBeInTheDocument();
  });

  describe("a task that asks more than once", () => {
    const asks = (state: string, text: string) =>
      HttpResponse.json({
        result: {
          kind: "task",
          id: "t1",
          status: { state, message: { role: "agent", parts: [{ text }] } },
        },
      });

    it("keeps the dialog open, shows the next question below, and masks by the new state", async () => {
      const replies = [
        asks("auth-required", "Sign in to GitHub"),
        asks("input-required", "Name this token?"),
        HttpResponse.json({ result: { kind: "task", id: "t1", status: { state: "completed" } } }),
      ];
      const sent: unknown[] = [];
      server.use(
        serveTasks([waiting("t1", "input-required", "Which repo?")]),
        http.post(MESSAGES_URL("t1"), async ({ request }) => {
          sent.push(await request.json());
          return replies[sent.length - 1];
        }),
      );
      renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
      const dialog = await openReply();

      // Turn 1: a plain answer, and the agent now wants a credential.
      await userEvent.type(within(dialog).getByRole("textbox"), "my-repo");
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
      const maskedField = await within(dialog).findByLabelText(/^Credential/);
      expect(maskedField).toHaveAttribute("type", "password");
      expect(maskedField).toHaveValue("");
      expect(maskedField).toHaveFocus();
      expect(within(dialog).getByText("Which repo?")).toBeInTheDocument();
      expect(within(dialog).getByText("Sign in to GitHub")).toBeInTheDocument();
      expect(within(dialog).getByText("Answer sent")).toBeInTheDocument();
      expect(toast.success).not.toHaveBeenCalled();

      // Turn 2: the credential, and the agent asks for a name in plain text.
      await userEvent.type(maskedField, "FAKE-TOKEN-0000"); // pragma: allowlist secret
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
      const field = await within(dialog).findByRole("textbox");
      expect(field.tagName).toBe("TEXTAREA");
      expect(field).toHaveValue("");
      expect(field).toHaveFocus();
      expect(within(dialog).getByText("Credential pasted")).toBeInTheDocument();
      expect(within(dialog).getByText("Name this token?")).toBeInTheDocument();
      expect(toast.success).not.toHaveBeenCalled();

      // Turn 3: a terminal state closes the dialog, and only now is the toast shown.
      await userEvent.type(field, "ci");
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(toast.success).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([{ text: "my-repo" }, { text: "FAKE-TOKEN-0000" }, { text: "ci" }]);
    });

    it("updates the row on every turn and announces the questions politely", async () => {
      server.use(
        serveTasks([waiting("t1", "input-required", "Which repo?")]),
        http.post(MESSAGES_URL("t1"), () => asks("input-required", "Which branch?")),
      );
      renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
      const dialog = await openReply();
      await userEvent.type(within(dialog).getByRole("textbox"), "my-repo");
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

      const next = await within(dialog).findByText("Which branch?");
      expect(next.closest("[aria-live]")).toHaveAttribute("aria-live", "polite");
      // The row behind the dialog carries the latest question.
      expect(screen.getAllByText("Which branch?").length).toBeGreaterThan(1);
    });

    it("scrolls the questions down to the newest one", async () => {
      // jsdom has no layout, so give every element a height to scroll to.
      const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(480);
      try {
        server.use(
          serveTasks([waiting("t1", "input-required", "Which repo?")]),
          http.post(MESSAGES_URL("t1"), () => asks("input-required", "Which branch?")),
        );
        renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
        const dialog = await openReply();
        await userEvent.type(within(dialog).getByRole("textbox"), "my-repo");
        await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

        const list = (await within(dialog).findByText("Which branch?")).closest("[aria-live]");
        await waitFor(() => expect(list).toHaveProperty("scrollTop", 480));
      } finally {
        height.mockRestore();
      }
    });

    it("clears the error of the previous turn", async () => {
      let calls = 0;
      server.use(
        serveTasks([waiting("t1", "input-required", "Which repo?")]),
        http.post(MESSAGES_URL("t1"), () => {
          calls += 1;
          return calls === 1
            ? HttpResponse.json({ detail: "boom" }, { status: 500 })
            : asks("input-required", "Which branch?");
        }),
      );
      renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
      const dialog = await openReply();
      await userEvent.type(within(dialog).getByRole("textbox"), "a");
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
      expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

      await within(dialog).findByText("Which branch?");
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    });

    it("does not show a question that repeats the credential just sent", async () => {
      const secret = "FAKE-TOKEN-not-a-real-secret-0000"; // pragma: allowlist secret
      server.use(
        serveTasks([waiting("t1", "auth-required", "Sign in to GitHub")]),
        http.post(MESSAGES_URL("t1"), () => asks("input-required", `Got '${secret}'. Name it?`)),
      );
      renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
      const dialog = await openReply();
      await userEvent.type(within(dialog).getByLabelText(/^Credential/), secret);
      await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

      await within(dialog).findByText("Credential pasted");
      expect(screen.queryByText(new RegExp(secret))).not.toBeInTheDocument();
    });
  });

  it("treats a rejected reply as a failure: the row follows it and the dialog shows the explanation", async () => {
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({
          result: {
            kind: "task",
            id: "t1",
            metadata: { severity: "warning" },
            status: {
              state: "rejected",
              message: { role: "agent", parts: [{ text: "That repo is archived." }] },
            },
          },
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByRole("textbox"), "old-repo");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("That repo is archived.");
    expect(toast.success).not.toHaveBeenCalled();
    expect(document.querySelector("time")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // The row is rejected now, with the explanation and the reply's own severity (a warning).
    expect(screen.getByText("That repo is archived.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reply/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Errors/ }));
    expect(screen.queryByText("That repo is archived.")).not.toBeInTheDocument();
  });

  it("shows a masked field with a visible required label", async () => {
    server.use(serveTasks([waiting("t1", "auth-required", "Sign in to GitHub")]));
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();

    const field = within(dialog).getByLabelText(/^Credential/);
    expect(field).toHaveAttribute("type", "password");
    expect(field).toBeRequired();
    const label = dialog.querySelector(`label[for="${field.id}"]`);
    expect(label).toHaveTextContent("Credential");
    expect(label).toHaveTextContent("*");
  });

  it("keeps focus in the answer field while the answer is sent, and when the send fails", async () => {
    server.use(
      serveTasks([waiting("t1", "input-required", "Which repo?")]),
      http.post(MESSAGES_URL("t1"), () => HttpResponse.json({ detail: "nope" }, { status: 400 })),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    const field = within(dialog).getByRole("textbox");
    await userEvent.type(field, "x");
    await userEvent.keyboard("{Enter}");

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("nope");
    expect(field).toHaveFocus();
    expect(field).not.toBeDisabled();
  });

  it("lets the user read the credential with the eye button, and hides it again on the next question", async () => {
    server.use(
      serveTasks([waiting("t1", "auth-required", "Sign in to GitHub")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({
          result: {
            kind: "task",
            id: "t1",
            status: {
              state: "auth-required",
              message: { role: "agent", parts: [{ text: "Sign in to GitLab" }] },
            },
          },
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    const field = within(dialog).getByLabelText(/^Credential/);
    await userEvent.type(field, "FAKE-TOKEN-0000"); // pragma: allowlist secret
    await userEvent.click(within(dialog).getByRole("button", { name: "Show credential" }));
    expect(field).toHaveAttribute("type", "text");
    await userEvent.click(within(dialog).getByRole("button", { name: "Hide credential" }));
    expect(field).toHaveAttribute("type", "password");

    await userEvent.click(within(dialog).getByRole("button", { name: "Show credential" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));
    await within(dialog).findByText("Sign in to GitLab");
    expect(within(dialog).getByLabelText(/^Credential/)).toHaveAttribute("type", "password");
    expect(within(dialog).getByRole("button", { name: "Show credential" })).toBeInTheDocument();
  });

  it("keeps a refused credential's explanation out of the dialog", async () => {
    const secret = "FAKE-TOKEN-not-a-real-secret-0000"; // pragma: allowlist secret
    server.use(
      serveTasks([waiting("t1", "auth-required", "Sign in to GitHub")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({
          result: {
            kind: "task",
            id: "t1",
            status: {
              state: "rejected",
              message: { role: "agent", parts: [{ text: `Refused '${secret}'` }] },
            },
          },
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByLabelText(/^Credential/), secret);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    // The agent did get the answer, so the copy must not read as a failed send.
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The agent received your answer and reported an error.",
    );
    expect(screen.queryByText(new RegExp(secret))).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("does not put the agent's reply text in the row after an auth-required answer", async () => {
    const secret = "FAKE-TOKEN-not-a-real-secret-0000"; // pragma: allowlist secret
    server.use(
      serveTasks([waiting("t1", "auth-required", "Sign in to GitHub")]),
      http.post(MESSAGES_URL("t1"), () =>
        HttpResponse.json({
          result: {
            kind: "task",
            id: "t1",
            status: {
              state: "working",
              message: { role: "agent", parts: [{ text: `Booked, using '${secret}'` }] },
            },
          },
        }),
      ),
    );
    renderWithProviders(<AgentTasksTab agentId="agent-1" canCancel canReply />);
    const dialog = await openReply();
    await userEvent.type(within(dialog).getByLabelText(/^Credential/), secret);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send answer" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("Task running", { selector: "p" })).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(secret))).not.toBeInTheDocument();
    expect(screen.getByText("No message from the agent.")).toBeInTheDocument();
  });
});
