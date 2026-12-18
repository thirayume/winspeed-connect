import { useEffect, useRef } from 'react';
import { socketService } from '../services/socket';
import { createSharedSocketEventDispatcher } from '../utils/perfClientGuard';

export interface SocketEventOptions {
  minJitterMs?: number;
  maxJitterMs?: number;
}

/**
 * React Hook to listen for one or more Socket.IO events sharing a single
 * jittered refresh dispatcher (preventing broadcast storms when multiple
 * related events arrive in the same burst).
 */
export function useSocketEvents(
  events: readonly string[],
  callback: () => unknown | Promise<unknown>,
  options: SocketEventOptions = {},
) {
  const latest = useRef(callback);
  latest.current = callback;
  const eventsKey = events.join('\u0000');
  const minJitterMs = options.minJitterMs ?? 500;
  const maxJitterMs = options.maxJitterMs ?? 1000;

  useEffect(() => {
    const names = eventsKey ? eventsKey.split('\u0000').filter(Boolean) : [];
    if (names.length === 0) return;

    const socket = socketService.connect();
    const dispatcher = createSharedSocketEventDispatcher(() => latest.current(), {
      minJitterMs,
      maxJitterMs,
      isHidden: () => typeof document !== 'undefined' && document.hidden,
    });

    const handleEvent = () => {
      dispatcher.request();
    };
    const onVisible = () => dispatcher.pause(document.hidden);

    for (const name of names) {
      socket.on(name, handleEvent);
    }
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      dispatcher.stop();
      for (const name of names) {
        socket.off(name, handleEvent);
      }
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [eventsKey, minJitterMs, maxJitterMs]);
}

/**
 * React Hook to listen for a single Socket.IO event.
 * Automatically connects to the socket server if not already connected.
 */
export function useSocketEvent<T>(
  eventName: string,
  callback: (data: T) => unknown | Promise<unknown>,
  options: SocketEventOptions = {},
) {
  const latest = useRef(callback);
  latest.current = callback;
  const minJitterMs = options.minJitterMs ?? 500;
  const maxJitterMs = options.maxJitterMs ?? 1000;

  useEffect(() => {
    const socket = socketService.connect();

    let data: T;
    const dispatcher = createSharedSocketEventDispatcher(() => latest.current(data), {
      minJitterMs,
      maxJitterMs,
      isHidden: () => typeof document !== 'undefined' && document.hidden,
    });

    const handleEvent = (value: T) => {
      data = value;
      dispatcher.request();
    };
    const onVisible = () => dispatcher.pause(document.hidden);

    socket.on(eventName, handleEvent);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      dispatcher.stop();
      socket.off(eventName, handleEvent);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [eventName, minJitterMs, maxJitterMs]);
}
