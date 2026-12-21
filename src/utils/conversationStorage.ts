import type { ChatMessage, Conversation } from '../types';

const LOCAL_CONV_KEY = 'minato_local_conversations_v1';
const LOCAL_MSG_KEY = 'minato_local_messages_v1';
const SELECTED_PROVIDER_KEY = 'minato_selected_provider_v1';

export function loadSelectedProviderLocal(): string {
  try {
    return String(window.localStorage.getItem(SELECTED_PROVIDER_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function saveSelectedProviderLocal(name: string): void {
  try {
    if (name) {
      window.localStorage.setItem(SELECTED_PROVIDER_KEY, name);
    } else {
      window.localStorage.removeItem(SELECTED_PROVIDER_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function loadLocalConversations(): Conversation[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_CONV_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c) => c && typeof c === 'object' && c.id && c.title)
      .slice(0, 40)
      .map((c) => ({
        id: String(c.id),
        title: String(c.title),
        created_at: String(c.created_at || new Date().toISOString()),
        updated_at: String(c.updated_at || new Date().toISOString()),
        message_count: Number(c.message_count || 0),
        ...(typeof c.customInstructions === 'string' && c.customInstructions
          ? { customInstructions: c.customInstructions }
          : {}),
      }));
  } catch {
    return [];
  }
}

export function saveLocalConversations(list: Conversation[]): void {
  try {
    window.localStorage.setItem(LOCAL_CONV_KEY, JSON.stringify(list.slice(0, 40)));
  } catch {
    // ignore quota errors
  }
}

export function loadLocalMessagesMap(): Record<string, ChatMessage[]> {
  try {
    const raw = window.localStorage.getItem(LOCAL_MSG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, ChatMessage[]>;
  } catch {
    return {};
  }
}

export function saveLocalMessagesForConversation(
  conversationId: string,
  msgs: ChatMessage[]
): void {
  try {
    const map = loadLocalMessagesMap();
    map[conversationId] = msgs.slice(-100);
    window.localStorage.setItem(LOCAL_MSG_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

export function deleteLocalConversationData(conversationId: string): void {
  try {
    const convs = loadLocalConversations().filter((c) => c.id !== conversationId);
    saveLocalConversations(convs);
    const map = loadLocalMessagesMap();
    delete map[conversationId];
    window.localStorage.setItem(LOCAL_MSG_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

export function formatHistoryForApi(
  messages: ChatMessage[],
  limit = 30
): Array<{ role: 'user' | 'assistant'; content: string }> {
  return messages.slice(-limit).map((m) => {
    if (!m.attachments || m.attachments.length === 0) {
      return { role: m.role, content: m.content };
    }
    const attachNote = m.attachments
      .map(
        (a) =>
          `[Archivo previo: ${a.filename} (${a.formatName}, ${a.validationStatus})]\n${a.extractedPreview}`
      )
      .join('\n\n');
    return {
      role: m.role,
      content: m.content ? `${m.content}\n\n${attachNote}` : attachNote,
    };
  });
}
