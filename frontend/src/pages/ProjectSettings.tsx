import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { projectsApi, type ProjectMember } from '../features/projects/api';
import { orgApi } from '../features/org/api';
import { Input } from '../components/Input';
import { Button } from '../components/Button';
import { Card } from '../components/Card';
import { ErrorBanner } from '../components/ErrorBanner';
import { PlusIcon, TrashIcon } from '../components/icons';
import { ApiRequestError } from '../lib/api';
import type { Project } from '../types';
import { useAuthStore } from '../store/authStore';

interface ProjectOutletContext {
  project: Project | null;
  refreshProject: () => void;
}

export function ProjectSettings() {
  const { projectId = '' } = useParams();
  const { project, refreshProject } = useOutletContext<ProjectOutletContext>();
  const navigate = useNavigate();

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-6">
      <div className="flex max-w-3xl flex-col gap-5">
        <ProjectDetailsForm projectId={projectId} project={project} onRenamed={refreshProject} />
        <MembersSection projectId={projectId} />
        <MemorySourcesNote />
        <ProjectDeleteSection projectId={projectId} project={project} onDeleted={() => navigate('/personal/chat', { replace: true })} />
      </div>
    </div>
  );
}

function ProjectDeleteSection({ projectId, project, onDeleted }: { projectId: string; project: Project | null; onDeleted: () => void }) {
  const user = useAuthStore((state) => state.user);
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [confirmation, setConfirmation] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!project || user?.id !== project.createdBy) return null;

  const handleDelete = async () => {
    setError(null);
    setLoading(true);
    try {
      await projectsApi.delete(projectId);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not delete this project.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card className="border-magenta-100">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-ink">Delete project</h2>
          <p className="mt-1 text-sm text-neutral-500">Remove this project and hide its files, memory and chats.</p>
        </div>
        {step === 0 && <Button variant="ghost" onClick={() => setStep(1)} className="shrink-0 text-magenta-600 hover:bg-magenta-50">Delete project</Button>}
      </div>

      <AnimatePresence initial={false}>
        {step > 0 && (
          <motion.div
            initial={{ opacity: 0, height: 0, marginTop: 0 }}
            animate={{ opacity: 1, height: 'auto', marginTop: 16 }}
            exit={{ opacity: 0, height: 0, marginTop: 0 }}
            className="overflow-hidden"
          >
            {step === 1 ? (
              <div className="rounded-xl border border-magenta-100 bg-magenta-50 p-4">
                <p className="text-sm font-medium text-ink">You’re about to delete “{project.name}”.</p>
                <p className="mt-1 text-sm text-neutral-600">It will no longer appear for you or your team. Its chats, files, and saved knowledge will be hidden.</p>
                <div className="mt-4 flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setStep(0)}>Cancel</Button>
                  <Button variant="secondary" onClick={() => setStep(2)}>I understand</Button>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-magenta-200 bg-white p-4">
                <p className="text-sm font-medium text-ink">Delete “{project.name}”?</p>
                <label className="mt-3 flex flex-col gap-1.5 text-sm font-medium text-ink">
                  To make sure, type <span className="font-mono text-magenta-600">{project.name}</span> below
                  <input
                    autoFocus
                    value={confirmation}
                    onChange={(e) => setConfirmation(e.target.value)}
                    className="rounded-lg border border-neutral-200 px-3 py-2 text-sm font-normal text-ink outline-none focus:border-magenta-500 focus:shadow-[0_0_0_3px_rgba(255,27,205,0.10)]"
                  />
                </label>
                <ErrorBanner message={error} />
                <div className="mt-4 flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => { setStep(0); setConfirmation(''); }}>Cancel</Button>
                  <Button variant="secondary" loading={loading} disabled={confirmation !== project.name} onClick={handleDelete}>Delete project</Button>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  );
}

function ProjectDetailsForm({
  projectId,
  project,
  onRenamed,
}: {
  projectId: string;
  project: Project | null;
  onRenamed: () => void;
}) {
  const [name, setName] = useState(project?.name || '');
  const [description, setDescription] = useState(project?.description || '');
  const [websiteUrl, setWebsiteUrl] = useState(project?.websiteUrl || '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (project) {
      setName(project.name);
      setDescription(project.description || '');
      setWebsiteUrl(project.websiteUrl || '');
    }
  }, [project]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaved(false);
    setLoading(true);
    try {
      await projectsApi.update(projectId, { name, description, websiteUrl });
      onRenamed();
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Something went wrong.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card>
      <h2 className="mb-3 font-display text-lg font-semibold text-ink">Project details</h2>
      <form onSubmit={handleSave} className="flex flex-col gap-3">
        <div>
          <Input label="Project name" value={name} onChange={(e) => setName(e.target.value)} required />
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-ink">Description</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={2000}
            rows={3}
            placeholder="What this project is for, its goals, and the information that belongs here…"
            className="w-full resize-y rounded-lg border border-neutral-200 bg-white px-3.5 py-2.5 text-sm text-ink shadow-xs outline-none transition-all placeholder:text-neutral-400 hover:border-neutral-300 focus:border-magenta-500 focus:shadow-[0_0_0_3px_rgba(255,27,205,0.10)]"
          />
          <span className="text-xs text-neutral-400">Quark AI uses this to decide which project each incoming message, email and file is about — name the client, brand and work it covers.</span>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-ink">Website URL</span>
          <input
            value={websiteUrl}
            onChange={(e) => setWebsiteUrl(e.target.value)}
            placeholder="https://example.com"
            inputMode="url"
            className="w-full rounded-lg border border-neutral-200 bg-white px-3.5 py-2.5 text-sm text-ink shadow-xs outline-none transition-all placeholder:text-neutral-400 hover:border-neutral-300 focus:border-magenta-500 focus:shadow-[0_0_0_3px_rgba(255,27,205,0.10)]"
          />
          <span className="text-xs text-neutral-400">This is context for relevance decisions; Quark does not automatically crawl the URL.</span>
        </label>
        <div className="flex justify-end"><Button type="submit" loading={loading}>Save</Button></div>
      </form>
      <ErrorBanner message={error} />
      <AnimatePresence>
        {saved && (
          <motion.p
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-2 text-sm text-magenta-600"
          >
            Saved.
          </motion.p>
        )}
      </AnimatePresence>
    </Card>
  );
}

function MembersSection({ projectId }: { projectId: string }) {
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [orgMembers, setOrgMembers] = useState<{ userId: string; email: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);

  const refreshMembers = () => projectsApi.listMembers(projectId).then((r) => setMembers(r.members));

  useEffect(() => {
    refreshMembers();
    orgApi.listMembers().then((r) => setOrgMembers(r.members));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const handleAdd = async (userId: string) => {
    setError(null);
    try {
      await projectsApi.addMember(projectId, userId);
      refreshMembers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Failed to add member.');
    }
  };

  const handleRemove = async (userId: string) => {
    setError(null);
    try {
      await projectsApi.removeMember(projectId, userId);
      refreshMembers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Failed to remove member.');
    }
  };

  const memberIds = new Set(members.map((m) => m.userId));
  const addable = orgMembers.filter((m) => !memberIds.has(m.userId));

  return (
    <Card>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-display text-lg font-semibold text-ink">Members</h2>
        <Button variant="ghost" onClick={() => setShowAdd((s) => !s)} className="gap-1.5">
          <PlusIcon className="h-3.5 w-3.5" />
          Add member
        </Button>
      </div>

      <ErrorBanner message={error} />

      <AnimatePresence initial={false}>
        {showAdd && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="mb-4 rounded-xl border border-neutral-150 bg-neutral-25 p-4">
              {addable.length === 0 ? (
                <p className="text-sm text-neutral-500">Everyone in the org is already on this project.</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {addable.map((m) => (
                    <li key={m.userId} className="flex items-center justify-between text-sm">
                      <span className="text-ink">{m.email}</span>
                      <Button variant="secondary" onClick={() => handleAdd(m.userId)}>
                        Add
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <ul className="flex flex-col divide-y divide-neutral-100 overflow-hidden rounded-xl border border-neutral-150">
        {members.map((m, i) => (
          <motion.li
            key={m.userId}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2, delay: Math.min(i * 0.03, 0.3) }}
            className="group flex items-center gap-3 px-4 py-3"
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-xs font-semibold text-white">
              {(m.name || m.email).trim().charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-ink">{m.name || m.email}</p>
              <p className="truncate text-xs text-neutral-500">{m.email}</p>
            </div>
            <button
              onClick={() => handleRemove(m.userId)}
              aria-label={`Remove ${m.email}`}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-neutral-400 opacity-70 transition-opacity duration-150 hover:text-magenta-500 focus-within:opacity-100 group-hover:opacity-100"
            >
              <TrashIcon className="h-3.5 w-3.5" />
            </button>
          </motion.li>
        ))}
      </ul>
    </Card>
  );
}

// Members choose what Quark AI may read on the Integrations page; each item
// is then filed under the project it's about. Nothing is linked per project.
function MemorySourcesNote() {
  return (
    <Card>
      <h2 className="font-display text-lg font-semibold text-ink">Where memory comes from</h2>
      <p className="mt-1 text-sm text-neutral-500">
        Each member chooses which WhatsApp chats, mailboxes and Cheerio connections Quark AI may read. Every new message
        is filed under the one project it's about, so anything about this project lands here on its own.{' '}
        <Link to="/integrations" className="font-medium text-magenta-600 hover:underline">
          Manage yours in Integrations
        </Link>
        .
      </p>
    </Card>
  );
}
