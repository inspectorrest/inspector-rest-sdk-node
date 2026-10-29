// Bayt muhasebeli FIFO. Öğeler head'den batch builder tarafından alınır ya da bayt sınırı
// aşıldığında sahibi tarafından en eskiden başlayarak atılır.
export class ByteQueue<T extends { size: number }> {
	private items: Array<T | undefined> = [];
	private head = 0;
	bytes = 0;

	get length(): number {
		return this.items.length - this.head;
	}

	peek(): T | undefined {
		return this.items[this.head];
	}

	push( item: T ): void {
		this.items.push(item);
		this.bytes += item.size;
	}

	shift(): T | undefined {
		const item = this.items[this.head];
		if(item === undefined) return undefined;
		this.items[this.head] = undefined;
		this.head++;
		this.bytes -= item.size;

		if(this.head > 1024 && this.head * 2 > this.items.length) {
			this.items = this.items.slice(this.head);
			this.head = 0;
		}
		return item;
	}

	clear(): T[] {
		const rest: T[] = [];
		for(let i = this.head; i < this.items.length; i++) {
			const item = this.items[i];
			if(item !== undefined) rest.push(item);
		}
		this.items = [];
		this.head = 0;
		this.bytes = 0;
		return rest;
	}

	/** Kuyruktayken bir öğenin boyutu değişince muhasebeyi doğru tutar. */
	adjust( delta: number ): void {
		this.bytes += delta;
	}
}
