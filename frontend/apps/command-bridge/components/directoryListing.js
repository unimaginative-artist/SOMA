export async function readDirectory(path, signal, request = fetch) {
  const res = await request(`/api/fs/list?path=${encodeURIComponent(path)}`, { signal });
  if (!res.ok) throw new Error('Directory unavailable');
  const data = await res.json();
  if (data.success !== true || !Array.isArray(data.files) ||
      !data.files.every(f => typeof f?.name === 'string' && typeof f.isDirectory === 'boolean')) {
    throw new Error('Invalid directory listing');
  }
  return data.files;
}
