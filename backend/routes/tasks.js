import express from 'express';
import {
  getTasksDueToday,
  getProjects,
  getCollaboratorsWithProjects,
  assignTask,
  applyLabelAndClearDue,
  clearDueDate,
  deleteTask,
  updateTask,
  closeTask,
  reopenTask,
  moveTaskToProject,
  getTask,
  rescheduleTask,
  getBacklogTasks,
  restoreBacklogTask,
  BACKLOG_LABEL,
  ROLLOVER_LIMIT,
} from '../services/todoist.js';
import { recordKeep, getRecentlyKeptIds } from '../services/taskDecisions.js';

const router = express.Router();

// Assignees whose tasks never enter the review deck — the user triages their
// own work, not a hire's. Matched by email, which is stable even if the
// collaborator changes their display name.
const EXCLUDED_ASSIGNEE_EMAILS = ['dmackisack@pm.me'];

// The card's Daniel chip assigns a task to this collaborator.
const DANIEL_EMAIL = 'dmackisack@pm.me';

router.get('/review-queue', async (req, res) => {
  try {
    const [tasks, projects, { collaborators, projectsByUser }] = await Promise.all([
      getTasksDueToday(),
      getProjects(),
      getCollaboratorsWithProjects(),
    ]);
    const byId = new Map(projects.map(p => [p.id, p]));

    // Resolve the excluded assignee emails to their Todoist user ids — tasks
    // only carry a responsible_uid, so we filter on the uid, not the email.
    const excludedUids = new Set(
      collaborators
        .filter(c => EXCLUDED_ASSIGNEE_EMAILS.includes((c.email ?? '').trim().toLowerCase()))
        .map(c => c.id)
    );

    const daniel = collaborators.find(
      c => (c.email ?? '').trim().toLowerCase() === DANIEL_EMAIL
    );
    const danielProjects = (daniel && projectsByUser.get(daniel.id)) || new Set();

    // Skip tasks the user already swiped "Keep" on today, so reloading the
    // deck later the same day doesn't re-ask about them.
    const recentlyKept = getRecentlyKeptIds();

    const queue = tasks
      .filter(t => !t.checked && !recentlyKept.has(t.id) && !excludedUids.has(t.responsible_uid))
      // Backlogged tasks belong on the Backlog page, not in the deck. Backlogging
      // clears the due date, so date:today normally won't return them anyway — this
      // catches the window between the label landing and the date being cleared.
      .filter(t => !(t.labels || []).includes(BACKLOG_LABEL))
      .map(t => {
        const project = byId.get(t.project_id);
        const parent = project?.parent_id ? byId.get(project.parent_id) : null;
        return {
          id: t.id,
          content: t.content,
          description: t.description,
          due: t.due,
          labels: t.labels,
          projectId: t.project_id,
          projectName: project?.name ?? null,
          parentProjectName: parent?.name ?? null,
          priority: t.priority,
          responsibleUid: t.responsible_uid ?? null,
          canAssignDaniel: danielProjects.has(t.project_id),
        };
      })
      // p1 first, then p2, p3, p4. The API stores p1 as 4 and p4 as 1. The sort
      // is stable, so tasks keep Todoist's order within each priority.
      .sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1));

    res.json({ queue, daniel: daniel ? { id: daniel.id } : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The Backlog: everything off the today list but not done, whether swiped there by hand
// or dropped by the nightly roll-forward after too many pushes. One label covers both, so
// they can't be told apart — but ordering by push count, worst first, puts what has been
// dying on the today list longest at the top, and `stalled` marks what crossed the limit.
router.get('/backlog', async (req, res) => {
  try {
    // A failed collaborator lookup only hides the Daniel button; the backlog still loads.
    const [tasks, projects, { collaborators, projectsByUser }] = await Promise.all([
      getBacklogTasks(),
      getProjects(),
      getCollaboratorsWithProjects().catch(() => ({ collaborators: [], projectsByUser: new Map() })),
    ]);
    const byId = new Map(projects.map(p => [p.id, p]));
    const daniel = collaborators.find(
      c => (c.email ?? '').trim().toLowerCase() === DANIEL_EMAIL
    );
    const danielProjects = (daniel && projectsByUser.get(daniel.id)) || new Set();

    const items = tasks
      .filter(t => !t.checked)
      .map(t => {
        const project = byId.get(t.project_id);
        const parent = project?.parent_id ? byId.get(project.parent_id) : null;
        return {
          id: t.id,
          content: t.content,
          labels: t.labels,
          priority: t.priority,
          postponedCount: t.postponed_count ?? 0,
          stalled: (t.postponed_count ?? 0) > ROLLOVER_LIMIT,
          addedAt: t.added_at,
          projectId: t.project_id,
          projectName: project?.name ?? null,
          parentProjectName: parent?.name ?? null,
          responsibleUid: t.responsible_uid ?? null,
        };
      })
      .sort((a, b) => b.postponedCount - a.postponedCount);

    // The row's Daniel button needs his shared projects, not a per-task flag, so it
    // can show or hide itself after a move to another project.
    res.json({
      items,
      rolloverLimit: ROLLOVER_LIMIT,
      daniel: daniel ? { id: daniel.id, projectIds: [...danielProjects] } : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Take one off the backlog: drops the label and sets today's date, or the date
// given as YYYY-MM-DD.
router.post('/:id/restore', async (req, res) => {
  try {
    const { date } = req.body;
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    const task = { id: req.params.id, labels: req.body.labels || [] };
    const result = await restoreBacklogTask(task, date);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/keep', (req, res) => {
  recordKeep(req.params.id);
  res.json({ ok: true });
});

router.post('/:id/backlog', async (req, res) => {
  try {
    const task = { id: req.params.id, labels: req.body.labels || [] };
    await applyLabelAndClearDue(task, BACKLOG_LABEL);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/someday', async (req, res) => {
  try {
    const task = { id: req.params.id, labels: req.body.labels || [] };
    await applyLabelAndClearDue(task, 'someday');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/remove-date', async (req, res) => {
  try {
    await clearDueDate(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/update', async (req, res) => {
  try {
    const { content, description } = req.body;
    if (content === undefined && description === undefined) {
      return res.status(400).json({ error: 'content or description is required' });
    }
    if (content !== undefined && !content.trim()) {
      return res.status(400).json({ error: 'content cannot be empty' });
    }
    await updateTask(req.params.id, { content, description });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/complete', async (req, res) => {
  try {
    await closeTask(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/reopen', async (req, res) => {
  try {
    await reopenTask(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Move a task to a different project. projectId is required — a task always
// belongs to a project (there is no top-level / parentless task).
router.post('/:id/move', async (req, res) => {
  try {
    const { projectId } = req.body;
    if (!projectId) {
      return res.status(400).json({ error: 'projectId is required' });
    }
    await moveTaskToProject(req.params.id, projectId);
    // A move into a project the assignee doesn't share can drop the assignee, so read
    // it back for the backlog's Daniel button. The move already succeeded, so a failed
    // read leaves responsibleUid out of the reply rather than failing the request.
    let responsibleUid;
    try {
      responsibleUid = (await getTask(req.params.id)).responsible_uid ?? null;
    } catch {
      responsibleUid = undefined;
    }
    res.json({ ok: true, responsibleUid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reschedule a task `days` from today. 0 is used by the swipe deck's undo to
// restore the original due date; the card's date picker can send any offset
// inside a year either side of today.
router.post('/:id/reschedule', async (req, res) => {
  try {
    const { days, due } = req.body;
    if (!Number.isInteger(days) || days < -365 || days > 365) {
      return res.status(400).json({ error: 'days must be a whole number between -365 and 365' });
    }
    const result = await rescheduleTask(req.params.id, days, due);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Assign a task to a collaborator; uid null removes the assignee (Back uses
// that to restore an unassigned task).
router.post('/:id/assign', async (req, res) => {
  try {
    const { uid } = req.body;
    if (uid !== null && (typeof uid !== 'string' || !uid)) {
      return res.status(400).json({ error: 'uid must be a user id or null' });
    }
    await assignTask(req.params.id, uid);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/delete', async (req, res) => {
  try {
    await deleteTask(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
