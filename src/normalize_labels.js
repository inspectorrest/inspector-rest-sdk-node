// Label birleşiminin sonucunu düz bir string→string map'ine indirger: boş/null/undefined
// value'lar düşer, kalan her şey string'e coerce edilir. Inspector şeması (request_labels)
// string key+value bekliyor.
module.exports = ( source ) => {
	const out = {};
	if(!source || typeof source !== 'object') return out;
	for(const [key, value] of Object.entries(source)) {
		if(value === null || value === undefined || value === '') continue;
		out[String(key)] = String(value);
	}
	return out;
};
