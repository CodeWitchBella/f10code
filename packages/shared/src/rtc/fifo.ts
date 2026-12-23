/** Below this, the entries taken from the front are few enough to leave in place. */
const COMPACT_FROM = 1024;

/**
 * A queue whose `shift` costs the same at any length. `Array.shift` moves every remaining entry, so
 * emptying a peer's hundred thousand tiny messages with it blocks the event loop for seconds.
 */
export class Fifo<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  get length() {
    return this.items.length - this.head;
  }

  push(item: T) {
    this.items.push(item);
  }

  peek(): T | undefined {
    return this.items[this.head];
  }

  shift(): T | undefined {
    if (this.head === this.items.length) return undefined;
    const item = this.items[this.head];
    this.items[this.head++] = undefined;
    if (this.head >= COMPACT_FROM && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  clear() {
    this.items = [];
    this.head = 0;
  }
}
