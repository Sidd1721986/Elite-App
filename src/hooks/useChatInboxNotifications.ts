import { useCallback, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { messageService } from '../services/messageService';
import type { Conversation } from '../types/types';

const POLL_MS = 30000;
const MAX_BACKOFF_MS = 300000;

const conversationSignature = (list: Conversation[]): string =>
    list.map(c => `${c.otherUserId}:${c.timestamp}:${c.unreadCount || 0}`).join('|');

/**
 * Loads message threads and exposes an unread total for the badge.
 * Unread state is surfaced via the badge only — no intrusive blocking Alert.
 */
export function useChatInboxNotifications() {
    const [conversations, setConversations] = useState<Conversation[]>([]);
    const lastSigRef = useRef('');
    // True only while the screen is focused; gates setState so a poll that resolves after
    // blur/unmount can't update an unmounted component (setState-after-unmount warning).
    const activeRef = useRef(false);
    // Prevents overlapping polls: on a slow network a 30s interval could otherwise fire a
    // second request before the first resolved, stacking duplicate calls.
    const inFlightRef = useRef(false);
    const failCountRef = useRef(0);

    const messageUnreadTotal = useMemo(
        () => conversations.reduce((n, c) => n + (c.unreadCount || 0), 0),
        [conversations],
    );

    const refreshInbox = useCallback(async () => {
        if (inFlightRef.current) { return; }
        inFlightRef.current = true;
        try {
            // No fallback to []: a single transient failure would wipe the thread list and
            // zero the unread badge. Keep the last known state and retry on the next poll.
            const conv = await messageService.getConversations();
            if (!activeRef.current) { return; }
            failCountRef.current = 0;
            const sorted = [...(conv || [])].sort(
                (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
            );
            const sig = conversationSignature(sorted);
            if (sig !== lastSigRef.current) {
                lastSigRef.current = sig;
                setConversations(sorted);
            }
        } catch {
            failCountRef.current += 1;
            /* keep last-known conversations */
        } finally {
            inFlightRef.current = false;
        }
    }, []);

    useFocusEffect(
        useCallback(() => {
            activeRef.current = true;
            failCountRef.current = 0;
            let appState = AppState.currentState;
            let timer: ReturnType<typeof setTimeout> | null = null;

            const scheduleNext = () => {
                if (!activeRef.current) { return; }
                if (timer) { clearTimeout(timer); }
                const delay = failCountRef.current === 0
                    ? POLL_MS
                    : Math.min(POLL_MS * Math.pow(2, failCountRef.current), MAX_BACKOFF_MS);
                timer = setTimeout(async () => {
                    if (appState === 'active' && activeRef.current) {
                        await refreshInbox();
                    }
                    scheduleNext();
                }, delay);
            };

            void refreshInbox().then(scheduleNext);

            const appStateSub = AppState.addEventListener('change', (next) => {
                appState = next;
                if (next === 'active') {
                    if (timer) { clearTimeout(timer); }
                    failCountRef.current = 0;
                    void refreshInbox().then(scheduleNext);
                }
            });
            return () => {
                activeRef.current = false;
                if (timer) { clearTimeout(timer); }
                appStateSub.remove();
            };
        }, [refreshInbox]),
    );

    return { messageUnreadTotal, refreshInbox, conversations };
}
