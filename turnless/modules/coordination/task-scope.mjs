// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export function assertTaskProjectsEnabled(db, source, target) {
  for (const id of new Set([source, target]))
    if (
      !db.prepare("SELECT 1 FROM turnless_task_projects WHERE project_id=? AND enabled=1").get(id)
    )
      throw Error("Task project is not enabled");
}

export function resolveTaskProject(store, { projectId, members, attachedProjectIds }, input) {
  let target = projectId;
  if (input.command === "task.assign" || input.command === "schedule.create") {
    const owner = members.find((m) => m.actor === input.owner);
    if (!owner) throw Error("Task owner is not an active attached Board member");
    target = owner.projectId;
  } else if (input.command.startsWith("task.") || input.command === "read") {
    const task = store.db.prepare("SELECT project_id FROM turnless_tasks WHERE id=?").get(input.id);
    if (task) target = task.project_id;
  } else if (input.command === "schedule.get" || input.command === "schedule.update") {
    const schedule = store.db
      .prepare("SELECT project_id FROM turnless_schedules WHERE id=?")
      .get(input.id);
    if (schedule) target = schedule.project_id;
  }
  const projects = new Set(attachedProjectIds ?? [projectId, ...members.map((m) => m.projectId)]);
  if (!projects.has(target))
    throw Error("Task project is no longer attached to this Board");
  if (input.command.startsWith("task.") || input.command.startsWith("schedule."))
    assertTaskProjectsEnabled(store.db, projectId, target);
  return target;
}
