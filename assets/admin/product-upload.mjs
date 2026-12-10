const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const completedUploads = new WeakMap();

// Keep transparency; only resize large camera images, leaving small files intact.
export async function prepareProductImage(file) {
  if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type)) {
    throw new Error('Choose a JPG, PNG, or WebP product image.');
  }
  if (!file.size) throw new Error('This image is empty. Please choose another image.');
  let prepared = file;
  if (file.size > 1024 * 1024) {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 2000 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (context) {
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const outputType = file.type === 'image/jpeg' ? 'image/webp' : file.type;
        const blob = await new Promise(resolve => canvas.toBlob(resolve, outputType, 0.85));
        if (blob && blob.size < file.size) {
          const name = blob.type === 'image/webp' ? file.name.replace(/\.[^.]*$/, '') + '.webp' : file.name;
          prepared = new File([blob], name, { type: blob.type });
        }
      }
    } catch (_) {
      // If this browser cannot decode the image, the original may still upload.
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (prepared.size > MAX_UPLOAD_BYTES) {
    throw new Error('This image is too large. Choose an image smaller than 10 MB.');
  }
  return prepared;
}

function sendImage(endpoint, options, progress) {
  if (!progress || typeof XMLHttpRequest === 'undefined') return fetch(endpoint, options);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpoint);
    for (const [name, value] of Object.entries(options.headers)) xhr.setRequestHeader(name, value);
    const abort = () => xhr.abort();
    if (options.signal.aborted) return reject(new DOMException('Upload timed out', 'AbortError'));
    options.signal.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => options.signal.removeEventListener('abort', abort);
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) progress(Math.min(99, 100 * event.loaded / event.total));
    };
    xhr.onload = () => resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status,
      json: async () => JSON.parse(xhr.responseText) });
    xhr.onerror = () => reject(new TypeError('Image service unreachable'));
    xhr.onabort = () => reject(new DOMException('Upload timed out', 'AbortError'));
    xhr.send(options.body);
  });
}

export async function uploadProductImage(file, { endpoint, apiKey, getToken, progress } = {}) {
  if (completedUploads.has(file)) {
    progress?.(100);
    return completedUploads.get(file);
  }
  const prepared = await prepareProductImage(file);
  progress?.(0);
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const token = await getToken();
      if (!token) throw new Error('Admin session expired. Please sign in again.');
      const response = await sendImage(endpoint, {
        method: 'POST', body: prepared, signal: controller.signal,
        headers: { apikey: apiKey, Authorization: 'Bearer ' + token, 'Content-Type': prepared.type },
      }, progress);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.secure_url?.startsWith('https://')) {
        const error = new Error((typeof payload.error === 'string' ? payload.error : payload.error?.message) || `Image upload failed (${response.status}).`);
        error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw error;
      }
      completedUploads.set(file, payload.secure_url);
      progress?.(100);
      return payload.secure_url;
    } catch (error) {
      const networkFailure = error.name === 'TypeError' || error.name === 'AbortError';
      if (!networkFailure && !error.retryable) throw error;
      if (attempt === 2) {
        if (!networkFailure) throw error;
        throw new Error('Could not reach the image service after 3 attempts. Your form is still here. Check your connection or try another network, then save again.');
      }
    } finally {
      clearTimeout(timeout);
    }
    await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
}
