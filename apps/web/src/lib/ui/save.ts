/** Saves `data` as the file `name` through the browser's own download, from this page: a download started inside a
 *  cross-origin frame does not work in every browser (Firefox bug 1676506). The file's type says only "a file", so
 *  that no browser shows it at this origin. Call it only right after the person asked for the file. */
export function saveFile(data: Blob | Uint8Array, name: string): void {
    const blob = new Blob([data instanceof Blob ? data : new Uint8Array(data)], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    // The download has the blob by now; the address is not needed again.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
