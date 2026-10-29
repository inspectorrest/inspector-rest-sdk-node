const KEY_RE = /^irk_([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)_(.+)$/;

export const API_HOST_SUFFIX = 'api.inspector.rest';

/** `irk_<org-slug>_<secret>` -> org slug; biçimi bozuk anahtar için undefined. */
export const org_slug_from_key = ( key: string ): string | undefined => KEY_RE.exec(key)?.[1];

/** Ingest origin: verilmişse `server_url` (yerel geliştirme), yoksa anahtardan türetilir. */
export const resolve_origin = ( key: string, server_url?: string ): string | undefined => {
	if(server_url) return new URL(server_url).origin;

	const slug = org_slug_from_key(key);
	return slug ? `https://${slug}.${API_HOST_SUFFIX}` : undefined;
};
