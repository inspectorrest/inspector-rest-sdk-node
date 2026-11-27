'use strict';
// Builds a realistic JSON body of a fixed size (bytes).
const make_body = ( bytes ) => {
	const items = [];
	let i = 0;
	const item = ( n ) => ({
		id: n,
		sku: `SKU-${String(n).padStart(6, '0')}`,
		name: `Product ${n}`,
		price: Number(((n * 1.37) % 500).toFixed(2)),
		in_stock: n % 3 !== 0,
		tags: ['alpha', 'beta', 'gamma'],
		dims: { w: n % 50, h: n % 30, d: n % 20 },
		description: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.',
	});
	let size = JSON.stringify({ data: items, pad: '' }).length;
	while(size < bytes - 300) {
		// Add whole blocks while far away, single items near the end (so the target is not exceeded).
		const step = bytes - size > 20_000 ? 50 : 1;
		for(let k = 0; k < step; k++) { const it = item(i++); items.push(it); size += JSON.stringify(it).length + 1; }
	}
	const base = JSON.stringify({ data: items, pad: '' });
	return Buffer.from(JSON.stringify({ data: items, pad: 'x'.repeat(Math.max(0, bytes - base.length)) }));
};

module.exports = { make_body };
