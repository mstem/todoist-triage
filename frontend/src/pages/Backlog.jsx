import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getBacklog, getProjectList, taskAction, restoreTask, moveTask, assignTask } from '../api.js';
import ParentPicker from '../components/ParentPicker.jsx';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatAdded(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${sameYear ? '' : ` ${d.getFullYear()}`}`;
}

function projectPath(item) {
  return [item.parentProjectName, item.projectName].filter(Boolean).join(' · ');
}

function localDate(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

// Same pattern as the triage card's due pill: a hidden native date input that the
// button opens. It commits on the native change event, which Chrome fires when the
// picker closes, not on every month-arrow click.
function DateButton({ disabled, onPick }) {
  const inputRef = useRef(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const min = localDate(tomorrow);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    function onChange() {
      // Escape restores the original value before closing; that isn't a pick.
      if (!el.value || el.value === el.defaultValue) return;
      const value = el.value;
      el.value = '';
      onPickRef.current(value);
    }
    el.addEventListener('change', onChange);
    return () => el.removeEventListener('change', onChange);
  }, []);

  function open() {
    const el = inputRef.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') el.showPicker();
    else el.click();
  }

  return (
    <>
      <button type="button" className="row-btn" disabled={disabled} onClick={open}>
        Pick a date
      </button>
      <input
        ref={inputRef}
        type="date"
        className="swipe-card__due-input"
        min={min}
        defaultValue=""
        tabIndex={-1}
        aria-hidden="true"
      />
    </>
  );
}

// Delete is the one action here with no undo, so the button asks twice: the first
// click arms it, a click anywhere else disarms it again.
function BacklogRow({
  item,
  limit,
  busy,
  armed,
  projects,
  daniel,
  onArm,
  onRestore,
  onSchedule,
  onComplete,
  onDelete,
  onMove,
  onAssign,
}) {
  const danielShares = Boolean(daniel && daniel.projectIds.includes(item.projectId));
  const assignedToDaniel = Boolean(daniel && item.responsibleUid === daniel.id);
  // Still shown on a task assigned to Daniel outside his projects, so it can be unassigned.
  const showDaniel = danielShares || assignedToDaniel;
  const added = formatAdded(item.addedAt);
  const title = item.stalled
    ? `Pushed forward ${item.postponedCount} times, past the limit of ${limit}`
    : `Pushed forward ${item.postponedCount} times`;
  return (
    <li className="backlog-row" data-busy={busy}>
      <span className="backlog-row__count" data-stalled={item.stalled} title={title}>
        {item.postponedCount}&times;
      </span>
      <div className="backlog-row__body">
        <p className="backlog-row__content">{item.content}</p>
        <p className="backlog-row__meta">
          {projectPath(item) || 'Inbox'}
          {added && <> &middot; added {added}</>}
        </p>
        {(projects.length > 0 || showDaniel) && (
          <div className="backlog-row__edit">
            {projects.length > 0 && (
              <ParentPicker
                allProjects={projects}
                currentId={item.projectId}
                disabled={busy}
                onSelect={onMove}
                label="Move to another project…"
                excludeDescendants={false}
              />
            )}
            {showDaniel && (
              <button
                type="button"
                className="row-btn row-btn--toggle"
                aria-pressed={assignedToDaniel}
                title={assignedToDaniel ? 'Unassign Daniel' : 'Assign to Daniel'}
                disabled={busy}
                onClick={() => onAssign(assignedToDaniel ? null : daniel.id)}
              >
                Daniel
              </button>
            )}
          </div>
        )}
      </div>
      <div className="backlog-row__actions">
        <button type="button" className="row-btn" disabled={busy} onClick={onRestore}>
          Back to today
        </button>
        <DateButton disabled={busy} onPick={onSchedule} />
        <button type="button" className="row-btn row-btn--done" disabled={busy} onClick={onComplete}>
          Done
        </button>
        <button
          type="button"
          className="row-btn row-btn--danger"
          disabled={busy}
          onClick={armed ? onDelete : onArm}
        >
          {armed ? 'Really delete' : 'Delete'}
        </button>
      </div>
    </li>
  );
}

export default function Backlog() {
  const [status, setStatus] = useState({ loading: true, items: null, limit: 21, daniel: null, error: null });
  const [projects, setProjects] = useState([]);
  const [busyId, setBusyId] = useState(null);
  const [armedId, setArmedId] = useState(null);
  const [actionError, setActionError] = useState(null);

  useEffect(() => {
    getBacklog()
      .then(d =>
        setStatus({
          loading: false,
          items: d.items,
          limit: d.rolloverLimit ?? 21,
          daniel: d.daniel,
          error: null,
        })
      )
      .catch(err => setStatus({ loading: false, items: null, limit: 21, daniel: null, error: err.message }));
    // The move picker is optional: if the project list fails, rows simply go without it.
    getProjectList()
      .then(l => setProjects(l.projects))
      .catch(() => {});
  }, []);

  const run = (item, fn) => async () => {
    setBusyId(item.id);
    setArmedId(null);
    setActionError(null);
    try {
      await fn();
      setStatus(s => ({ ...s, items: s.items.filter(i => i.id !== item.id) }));
    } catch (err) {
      setActionError(`${item.content}: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  // Edits keep the row on the page and patch it in place with what changed.
  const edit = (item, fn, patch) => async () => {
    setBusyId(item.id);
    setArmedId(null);
    setActionError(null);
    try {
      const result = await fn();
      const changes = typeof patch === 'function' ? patch(result) : patch;
      setStatus(s => ({
        ...s,
        items: s.items.map(i => (i.id === item.id ? { ...i, ...changes } : i)),
      }));
    } catch (err) {
      setActionError(`${item.content}: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  function parentName(target) {
    const segs = target.path ? target.path.split(' / ') : [];
    return segs.length ? segs[segs.length - 1] : null;
  }

  const items = status.items;
  const stalled = items ? items.filter(i => i.stalled).length : 0;

  return (
    <div className="page" onClick={() => setArmedId(null)}>
      <Link to="/" className="back-link">
        ← Home
      </Link>
      <header className="backlog-header">
        <h1>Backlog</h1>
        {items && items.length > 0 && (
          <span className="backlog-count">{items.length}</span>
        )}
      </header>
      <p className="backlog-intro">
        Off the today deck but not done — swiped here, or pushed to tomorrow more than{' '}
        {status.limit} times until the nightly roll-forward stopped moving them.
        {stalled > 0 && <> {stalled} of these stalled their way here, marked in amber.</>}{' '}
        Ordered by how many times each has been pushed.
      </p>

      {status.loading && (
        <div className="loading-state">
          <div className="spinner" aria-hidden="true" />
          <p>Loading the backlog…</p>
        </div>
      )}

      {status.error && <p className="error-banner">Couldn't load the backlog: {status.error}</p>}
      {actionError && <p className="error-banner">{actionError}</p>}

      {items && items.length === 0 && (
        <div className="placeholder">
          <h2>The backlog is empty</h2>
          <p>Nothing has been swiped off the today deck or left to stall on it.</p>
        </div>
      )}

      {items && items.length > 0 && (
        <ul className="backlog-list">
          {items.map(item => (
            <BacklogRow
              key={item.id}
              item={item}
              limit={status.limit}
              projects={projects}
              daniel={status.daniel}
              busy={busyId === item.id}
              armed={armedId === item.id}
              onArm={e => {
                e.stopPropagation();
                setArmedId(item.id);
              }}
              onRestore={run(item, () => restoreTask(item.id, item.labels))}
              onSchedule={date => run(item, () => restoreTask(item.id, item.labels, date))()}
              onComplete={run(item, () => taskAction(item.id, 'complete'))}
              onDelete={run(item, () => taskAction(item.id, 'delete'))}
              onMove={target =>
                edit(item, () => moveTask(item.id, target.id), result => ({
                  projectId: target.id,
                  projectName: target.name,
                  parentProjectName: parentName(target),
                  ...(result?.responsibleUid !== undefined && { responsibleUid: result.responsibleUid }),
                }))()
              }
              onAssign={uid =>
                edit(item, () => assignTask(item.id, uid), { responsibleUid: uid })()
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}
