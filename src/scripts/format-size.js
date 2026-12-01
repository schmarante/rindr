// Data size for transfer displays ("8.4 MB", "157 MB", "1.2 GB") – distributed rendering (scene to the clients) and the
// status display; its own module so the status display does not pull the distributed modules into the start bundle
export function formatSize(bytes, locale) {
    const mb = bytes / 2 ** 20;
    if (mb >= 1024) return `${(mb / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} GB`;
    return `${mb.toLocaleString(locale, { maximumFractionDigits: mb < 10 ? 1 : 0 })} MB`;
}
