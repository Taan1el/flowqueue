import { useEffect, useRef } from 'react';

/**
 * Keeps keyboard focus on the page when the control that had it is removed, for example the
 * Replay button of a dead letter that has just been replayed. The browser drops focus to the
 * page body then, and a keyboard user would have to tab in from the top again.
 *
 * Call the returned function with the position of the item being removed. When `items` next
 * changes and focus has been lost, focus moves to whatever now stands at that position (the
 * next item, or the last one), or to `fallback` when the list is empty. If focus is somewhere
 * else, nothing is moved.
 */
export function useFocusAfterRemoval(
  items: readonly unknown[],
  targets: () => HTMLElement[],
  fallback: () => HTMLElement | null
): (index: number) => void {
  const pending = useRef<number | null>(null);
  const read = useRef({ targets, fallback });
  read.current = { targets, fallback };

  useEffect(() => {
    const index = pending.current;
    if (index === null) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    pending.current = null;
    const list = read.current.targets();
    (list[Math.min(index, list.length - 1)] ?? read.current.fallback())?.focus();
  }, [items]);

  return (index: number) => {
    pending.current = index;
  };
}
