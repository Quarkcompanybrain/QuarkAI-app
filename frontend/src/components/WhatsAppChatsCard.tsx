import { useEffect, useState } from 'react';
import { integrationsApi } from '../features/integrations/api';
import { Card } from './Card';
import { ErrorBanner } from './ErrorBanner';
import { ToggleSwitch } from './ToggleSwitch';
import { ApiRequestError } from '../lib/api';
import type { Integration, WhatsAppChat } from '../types';

const MAX_BROWSE_CHATS = 10;

/**
 * The chats and groups Quark AI may read on one connected WhatsApp account.
 * Messages in a readable chat are filed under whichever of the owner's
 * projects they're about; everything else is never read.
 */
export function WhatsAppChatsCard({ integration }: { integration: Integration }) {
  const [chats, setChats] = useState<WhatsAppChat[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [busyJid, setBusyJid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    integrationsApi
      .listChats(integration.id)
      .then((res) => setChats(res.chats))
      .catch(() => setError('Could not load your chats.'))
      .finally(() => setLoading(false));
  }, [integration.id]);

  const query = search.trim().toLowerCase();
  const matches = query ? chats.filter((chat) => (chat.name || chat.jid).toLowerCase().includes(query)) : chats;
  const readable = matches.filter((chat) => chat.readEnabled);
  const others = matches.filter((chat) => !chat.readEnabled);
  // Readable chats are always listed; browsing shows the most recent few until the user searches.
  const browse = query ? others : others.slice(0, MAX_BROWSE_CHATS);
  const readableCount = chats.filter((chat) => chat.readEnabled).length;

  const toggle = async (chat: WhatsAppChat) => {
    setError(null);
    setBusyJid(chat.jid);
    try {
      const res = await integrationsApi.setChatReadable(integration.id, chat.jid, !chat.readEnabled);
      setChats((current) => current.map((c) => (c.jid === chat.jid ? { ...c, readEnabled: res.readEnabled } : c)));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Something went wrong.');
    } finally {
      setBusyJid(null);
    }
  };

  const row = (chat: WhatsAppChat) => (
    <li key={chat.jid} className="flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-ink">{chat.name || chat.jid}</p>
        <p className="text-xs text-neutral-500">
          {chat.isGroup ? 'Group' : 'Individual chat'}
          {chat.lastMessageAt ? ` · last message ${new Date(chat.lastMessageAt).toLocaleDateString()}` : ''}
        </p>
      </div>
      <ToggleSwitch
        checked={Boolean(chat.readEnabled)}
        disabled={busyJid === chat.jid}
        onToggle={() => toggle(chat)}
        label={`Let Quark AI read ${chat.name || chat.jid}`}
      />
    </li>
  );

  return (
    <Card className="sm:col-span-2">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 className="font-display text-base font-semibold text-ink">Chats Quark AI can read</h2>
        <span className="text-xs font-medium text-neutral-400">
          {readableCount} on {integration.phoneNumber || 'this account'}
        </span>
      </div>
      <p className="mb-4 text-sm text-neutral-500">
        Turn on the chats and groups Quark AI may read. Each new message is filed under the project it's about, among
        the projects you're a member of; messages about none of them are skipped. Chats you leave off are never read.
      </p>

      <ErrorBanner message={error} />

      {loading ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : chats.length === 0 ? (
        <p className="text-sm text-neutral-500">No chats yet. They appear here as messages arrive on this account.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <input
            type="text"
            placeholder="Search chats and groups…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full rounded-lg border border-neutral-200 bg-white px-3.5 py-2 text-sm text-ink shadow-xs outline-none transition-all duration-200 ease-smooth placeholder:text-neutral-400 hover:border-neutral-300 focus:border-magenta-500 focus:shadow-[0_0_0_3px_rgba(255,27,205,0.10)]"
          />
          {readable.length + browse.length === 0 ? (
            <p className="text-sm text-neutral-500">No chats match "{search}".</p>
          ) : (
            <ul className="flex flex-col divide-y divide-neutral-100 overflow-hidden rounded-xl border border-neutral-150">
              {readable.map(row)}
              {readable.length > 0 && browse.length > 0 && (
                <li className="bg-neutral-25 px-4 py-2 text-xs font-medium uppercase tracking-wide text-neutral-400">
                  {query ? 'Other matching chats' : 'Recent chats'}
                </li>
              )}
              {browse.map(row)}
            </ul>
          )}
          {!query && others.length > browse.length && (
            <p className="text-xs text-neutral-400">Search to find any of your other {others.length - browse.length} chats.</p>
          )}
        </div>
      )}
    </Card>
  );
}
