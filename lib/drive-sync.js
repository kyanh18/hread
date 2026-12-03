/* ====================================================================
   KHO TRUYỆN - Incremental Binary Google Drive Sync Manager
   Packs each story independently into story_<id>.zip via ZipStore
   ==================================================================== */

(function (global) {
  function getZipStore() {
    if (typeof window !== 'undefined' && window.ZipStore) {
      return window.ZipStore;
    }
    if (typeof require === 'function') {
      return require('./zip-store.js');
    }
    throw new Error('Không tìm thấy thư viện ZipStore (lib/zip-store.js)!');
  }

  function getImageExt(mimeOrName) {
    const str = String(mimeOrName || '').toLowerCase();
    if (str.includes('png')) return 'png';
    if (str.includes('webp')) return 'webp';
    if (str.includes('gif')) return 'gif';
    if (str.includes('avif')) return 'avif';
    return 'jpg';
  }

  function getMimeFromFilename(filename) {
    const lower = String(filename || '').toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.avif')) return 'image/avif';
    return 'image/jpeg';
  }

  class DriveSyncManager {
    constructor(app) {
      this.app = app;
      this.selectiveManifest = null;
      this.selectiveItems = [];
      this.selectiveSelectedIds = new Set();
      this._rootFolderId = null;
      this._storiesFolderId = null;
    }

    getFolderName() {
      const fromApp = this.app?.gdriveFolderName;
      const fromStorage =
        typeof localStorage !== 'undefined'
          ? localStorage.getItem('khotruyen_gdrive_folder_name')
          : '';
      return (fromApp || fromStorage || 'KhoTruyen').trim() || 'KhoTruyen';
    }

    getContentSig(story) {
      return `${story.imageCount || 0}_${story.updatedAt || story.createdAt || 0}`;
    }

    async fetchWithAuthRetry(url, options = {}) {
      let token = await this.app.initGoogleAuth(false);
      const makeReq = (tok) => {
        const headers = { ...(options.headers || {}), Authorization: `Bearer ${tok}` };
        return fetch(url, { ...options, headers });
      };

      let res = await makeReq(token);
      if (res.status === 401) {
        token = await this.app.initGoogleAuth(true);
        res = await makeReq(token);
      }
      return res;
    }

    async getOrCreateFolder(name, parentId = null) {
      const cleanName = String(name || 'KhoTruyen').trim();
      const escaped = cleanName.replace(/'/g, "\\'");
      let q = `mimeType = 'application/vnd.google-apps.folder' and name = '${escaped}' and trashed = false`;
      if (parentId) {
        q = `'${parentId}' in parents and ${q}`;
      }

      const searchRes = await this.fetchWithAuthRetry(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)`
      );
      if (searchRes.ok) {
        const searchData = await searchRes.json();
        if (Array.isArray(searchData.files) && searchData.files.length > 0) {
          return searchData.files[0].id;
        }
      }

      const metadata = {
        name: cleanName,
        mimeType: 'application/vnd.google-apps.folder',
      };
      if (parentId) {
        metadata.parents = [parentId];
      }

      const createRes = await this.fetchWithAuthRetry('https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(metadata),
      });
      if (!createRes.ok) {
        throw new Error(`Không thể tạo thư mục "${cleanName}" trên Drive (HTTP ${createRes.status})`);
      }
      const created = await createRes.json();
      return created.id;
    }

    async findFileInFolder(fileName, folderId) {
      const escaped = String(fileName).replace(/'/g, "\\'");
      let q = `name = '${escaped}' and trashed = false`;
      if (folderId) {
        q = `'${folderId}' in parents and ${q}`;
      }
      const res = await this.fetchWithAuthRetry(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,modifiedTime)`
      );
      if (!res.ok) return null;
      const data = await res.json();
      return Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
    }

    async downloadJsonFile(fileId) {
      const res = await this.fetchWithAuthRetry(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`
      );
      if (!res.ok) {
        throw new Error(`Không thể đọc file từ Drive (HTTP ${res.status})`);
      }
      return res.json();
    }

    async initiateResumableSession({ fileId, fileName, folderId, mimeType, totalBytes }) {
      const endpoint = fileId
        ? `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=resumable`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';
      const method = fileId ? 'PATCH' : 'POST';
      const metadata = fileId
        ? { name: fileName }
        : {
            name: fileName,
            mimeType,
            ...(folderId ? { parents: [folderId] } : {}),
          };

      const initRes = await this.fetchWithAuthRetry(endpoint, {
        method,
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mimeType,
          'X-Upload-Content-Length': String(totalBytes),
        },
        body: JSON.stringify(metadata),
      });

      if (!initRes.ok) {
        throw new Error(`Khởi tạo tải lên "${fileName}" thất bại (HTTP ${initRes.status})`);
      }

      const sessionUrl = initRes.headers.get('Location');
      if (!sessionUrl) {
        throw new Error(`Google Drive không trả về URL phiên tải lên cho "${fileName}"`);
      }
      return sessionUrl;
    }

    async probeResumableOffset(sessionUrl, totalBytes) {
      const probeRes = await fetch(sessionUrl, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes */${totalBytes}` },
      });
      if (probeRes.status === 200 || probeRes.status === 201) {
        const data = await probeRes.json().catch(() => ({}));
        return { completed: true, data };
      }
      if (probeRes.status === 308) {
        const rangeHeader = probeRes.headers.get('Range');
        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=0-(\d+)/i);
          if (match) {
            return { completed: false, offset: Number(match[1]) + 1 };
          }
        }
        return { completed: false, offset: 0 };
      }
      return { completed: false, offset: null, status: probeRes.status };
    }

    async resumableUploadWithRetry(blob, options = {}) {
      const {
        fileId = null,
        fileName,
        folderId = null,
        mimeType = 'application/zip',
        onProgress = null,
      } = options;

      const totalBytes = blob.size;
      const chunkSize = 2 * 1024 * 1024; // 2 MB chunks

      let sessionUrl = await this.initiateResumableSession({
        fileId,
        fileName,
        folderId,
        mimeType,
        totalBytes,
      });

      if (totalBytes === 0) {
        const emptyRes = await fetch(sessionUrl, {
          method: 'PUT',
          headers: { 'Content-Length': '0' },
          body: blob,
        });
        if (!emptyRes.ok) {
          throw new Error(`Tải file rỗng thất bại (HTTP ${emptyRes.status})`);
        }
        return emptyRes.json().catch(() => ({ id: fileId }));
      }

      let offset = 0;
      while (offset < totalBytes) {
        let uploadedChunk = false;
        let lastError = null;

        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) {
            const backoffMs = 800 * Math.pow(2, attempt - 1);
            await new Promise((r) => setTimeout(r, backoffMs));
            try {
              const probe = await this.probeResumableOffset(sessionUrl, totalBytes);
              if (probe.completed) {
                if (onProgress) onProgress(totalBytes, totalBytes);
                return probe.data;
              }
              if (typeof probe.offset === 'number') {
                offset = probe.offset;
              }
            } catch (probeErr) {
              // Ignore probe error and retry chunk
            }
          }

          const nextEnd = Math.min(offset + chunkSize, totalBytes);
          const chunk = blob.slice(offset, nextEnd);

          try {
            const chunkRes = await fetch(sessionUrl, {
              method: 'PUT',
              headers: {
                'Content-Range': `bytes ${offset}-${nextEnd - 1}/${totalBytes}`,
              },
              body: chunk,
            });

            if (chunkRes.status === 308) {
              const rangeHeader = chunkRes.headers.get('Range');
              const match = rangeHeader ? rangeHeader.match(/bytes=0-(\d+)/i) : null;
              offset = match ? Number(match[1]) + 1 : nextEnd;
              if (onProgress) onProgress(offset, totalBytes);
              uploadedChunk = true;
              break;
            }

            if (chunkRes.status === 200 || chunkRes.status === 201) {
              const result = await chunkRes.json().catch(() => ({ id: fileId }));
              offset = totalBytes;
              if (onProgress) onProgress(totalBytes, totalBytes);
              return result;
            }

            if (chunkRes.status === 401) {
              await this.app.initGoogleAuth(true);
              sessionUrl = await this.initiateResumableSession({
                fileId,
                fileName,
                folderId,
                mimeType,
                totalBytes,
              });
              offset = 0;
              lastError = new Error('Phiên đăng nhập Google hết hạn, đang làm mới...');
              continue;
            }

            lastError = new Error(`Lỗi tải lên phần dữ liệu (HTTP ${chunkRes.status})`);
          } catch (netErr) {
            lastError = netErr;
          }
        }

        if (!uploadedChunk) {
          throw lastError || new Error(`Không thể tải "${fileName}" lên Google Drive!`);
        }
      }

      return { id: fileId };
    }

    async packStoryZipBlob(story) {
      const ZipStore = getZipStore();
      const images = await this.app.db.getImagesByStory(story.id);
      const entries = [];
      const imagesMeta = [];

      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        let payload = img.data;
        if (typeof payload === 'string' && payload.startsWith('data:')) {
          payload = await this.app.dataUrlToBlob(payload);
        }
        const ext = getImageExt(payload?.type || img.name);
        const zipImgName = `img_${String(i).padStart(4, '0')}.${ext}`;
        imagesMeta.push({
          id: img.id || this.app.generateId(),
          name: img.name || `Trang ${i + 1}`,
          order: img.order ?? i,
          fileName: zipImgName,
        });
        if (payload) {
          entries.push({ name: zipImgName, data: payload });
        }
      }

      const meta = {
        id: story.id,
        name: story.name,
        coverData: story.coverData || '',
        imageCount: images.length,
        hitomiGalleryId: story.hitomiGalleryId || null,
        artists: Array.isArray(story.artists) ? story.artists : [],
        tags: Array.isArray(story.tags) ? story.tags : [],
        language: story.language || '',
        favorite: Boolean(story.favorite),
        favoriteUpdatedAt: story.favoriteUpdatedAt || 0,
        lastReadPage: story.lastReadPage || 1,
        lastReadRatio: story.lastReadRatio || 0,
        lastReadAt: story.lastReadAt || 0,
        bookmarks: Array.isArray(story.bookmarks) ? story.bookmarks : [],
        createdAt: story.createdAt || Date.now(),
        updatedAt: story.updatedAt || Date.now(),
        imagesMeta,
      };

      entries.unshift({ name: 'meta.json', data: JSON.stringify(meta) });
      return ZipStore.createZipBlob(entries);
    }

    buildManifestStoryEntry(story, driveFileId, sizeBytes) {
      return {
        id: story.id,
        name: story.name,
        hitomiGalleryId: story.hitomiGalleryId || null,
        imageCount: story.imageCount || 0,
        artists: Array.isArray(story.artists) ? story.artists : [],
        tags: Array.isArray(story.tags) ? story.tags : [],
        language: story.language || '',
        favorite: Boolean(story.favorite),
        favoriteUpdatedAt: story.favoriteUpdatedAt || 0,
        lastReadPage: story.lastReadPage || 1,
        lastReadRatio: story.lastReadRatio || 0,
        lastReadAt: story.lastReadAt || 0,
        bookmarks: Array.isArray(story.bookmarks) ? story.bookmarks : [],
        createdAt: story.createdAt || Date.now(),
        updatedAt: story.updatedAt || Date.now(),
        contentSig: this.getContentSig(story),
        driveFileId,
        sizeBytes,
      };
    }

    buildProgressSyncPayload(stories, categories, existingRemote = null) {
      const mergedStories = { ...(existingRemote?.stories || {}) };
      for (const s of stories) {
        mergedStories[s.id] = {
          id: s.id,
          name: s.name,
          hitomiGalleryId: s.hitomiGalleryId || null,
          lastReadPage: s.lastReadPage || 1,
          lastReadRatio: s.lastReadRatio || 0,
          lastReadAt: s.lastReadAt || 0,
          bookmarks: Array.isArray(s.bookmarks) ? s.bookmarks : [],
          favorite: Boolean(s.favorite),
          favoriteUpdatedAt: s.favoriteUpdatedAt || 0,
        };
      }
      return {
        app: 'KhoTruyen',
        format: 'progress-sync-v1',
        updatedAt: Date.now(),
        categories: categories.map((c) => ({
          id: c.id,
          name: c.name,
          storyIds: Array.isArray(c.storyIds) ? c.storyIds : [],
          createdAt: c.createdAt || Date.now(),
          updatedAt: c.updatedAt || Date.now(),
        })),
        stories: mergedStories,
      };
    }

    async runIncrementalBackup() {
      try {
        this.app.showBackupProgress('Đang kết nối Google Drive...', 5);
        await this.app.initGoogleAuth(false);

        this.app.showBackupProgress('Đang chuẩn bị thư mục Drive...', 10);
        const rootFolderId = await this.getOrCreateFolder(this.getFolderName());
        const storiesFolderId = await this.getOrCreateFolder('stories', rootFolderId);

        this.app.showBackupProgress('Đang kiểm tra manifest trên Drive...', 15);
        const manifestFile = await this.findFileInFolder('manifest.json', rootFolderId);
        let existingManifest = null;
        if (manifestFile) {
          try {
            existingManifest = await this.downloadJsonFile(manifestFile.id);
          } catch (e) {
            console.warn('Could not read existing manifest.json:', e);
          }
        }

        const localStories = await this.app.db.getAllStories();
        const localCategories = await this.app.db.getAllCategories();

        if (localStories.length === 0 && localCategories.length === 0) {
          this.app.showToast('Kho truyện đang trống, không có gì để sao lưu!', 'error');
          this.app.hideBackupProgress();
          return;
        }

        const existingMap = existingManifest?.stories || {};
        const nextStoriesMap = { ...existingMap };
        const toUpload = [];
        let skippedCount = 0;

        for (const story of localStories) {
          const sig = this.getContentSig(story);
          const remoteEntry = existingMap[story.id];
          if (remoteEntry && remoteEntry.contentSig === sig && remoteEntry.driveFileId) {
            nextStoriesMap[story.id] = this.buildManifestStoryEntry(
              story,
              remoteEntry.driveFileId,
              remoteEntry.sizeBytes || 0
            );
            skippedCount++;
          } else {
            toUpload.push(story);
          }
        }

        for (let i = 0; i < toUpload.length; i++) {
          const story = toUpload[i];
          const basePct = 18 + Math.round((i / Math.max(1, toUpload.length)) * 68);
          this.app.showBackupProgress(
            `Đang đồng bộ bộ ${i + 1}/${toUpload.length}: ${story.name}...`,
            basePct
          );

          const zipName = `story_${story.id}.zip`;
          let existingFileId = existingMap[story.id]?.driveFileId || null;
          if (!existingFileId) {
            const foundZip = await this.findFileInFolder(zipName, storiesFolderId);
            if (foundZip) existingFileId = foundZip.id;
          }

          let zipBlob = await this.packStoryZipBlob(story);
          const sizeBytes = zipBlob.size;

          const uploaded = await this.resumableUploadWithRetry(zipBlob, {
            fileId: existingFileId,
            fileName: zipName,
            folderId: storiesFolderId,
            mimeType: 'application/zip',
            onProgress: (loaded, total) => {
              const stepSpan = 68 / Math.max(1, toUpload.length);
              const pct = Math.round(basePct + (loaded / Math.max(1, total)) * stepSpan);
              this.app.showBackupProgress(
                `Đang đồng bộ bộ ${i + 1}/${toUpload.length}: ${story.name} (${Math.round((loaded / Math.max(1, total)) * 100)}%)`,
                pct
              );
            },
          });

          zipBlob = null; // Free blob memory before next story
          nextStoriesMap[story.id] = this.buildManifestStoryEntry(
            story,
            uploaded?.id || existingFileId,
            sizeBytes
          );
        }

        this.app.showBackupProgress('Đang cập nhật manifest.json...', 90);
        const nextManifest = {
          app: 'KhoTruyen',
          format: 'incremental-zip-v1',
          updatedAt: Date.now(),
          categories: localCategories,
          stories: nextStoriesMap,
        };
        const manifestBlob = new Blob([JSON.stringify(nextManifest)], { type: 'application/json' });
        await this.resumableUploadWithRetry(manifestBlob, {
          fileId: manifestFile?.id || null,
          fileName: 'manifest.json',
          folderId: rootFolderId,
          mimeType: 'application/json',
        });

        this.app.showBackupProgress('Đang cập nhật progress_sync.json...', 95);
        const progressFile = await this.findFileInFolder('progress_sync.json', rootFolderId);
        let existingProgress = null;
        if (progressFile) {
          try {
            existingProgress = await this.downloadJsonFile(progressFile.id);
          } catch (e) {}
        }
        const progressPayload = this.buildProgressSyncPayload(
          localStories,
          localCategories,
          existingProgress
        );
        const progressBlob = new Blob([JSON.stringify(progressPayload)], { type: 'application/json' });
        await this.resumableUploadWithRetry(progressBlob, {
          fileId: progressFile?.id || null,
          fileName: 'progress_sync.json',
          folderId: rootFolderId,
          mimeType: 'application/json',
        });

        this.app.showBackupProgress('Đã đồng bộ gia tăng lên Google Drive ✓', 100);
        this.app.showToast(
          toUpload.length > 0
            ? `Đã đồng bộ ${toUpload.length} bộ mới/sửa (giữ nguyên ${skippedCount} bộ) ✓`
            : `Kho Drive đã cập nhật sẵn (${skippedCount} bộ không đổi) ✓`,
          'success'
        );
        setTimeout(() => this.app.hideBackupProgress(), 1600);
      } catch (err) {
        console.error('Incremental Drive backup error:', err);
        this.app.showToast('Lỗi sao lưu gia tăng: ' + err.message, 'error');
        this.app.hideBackupProgress();
      }
    }

    async openSelectiveRestore() {
      try {
        this.app.showBackupProgress('Đang kết nối Google Drive...', 15);
        await this.app.initGoogleAuth(false);

        const rootFolderId = await this.getOrCreateFolder(this.getFolderName());
        this._rootFolderId = rootFolderId;
        this._storiesFolderId = await this.getOrCreateFolder('stories', rootFolderId);

        this.app.showBackupProgress('Đang đọc danh sách manifest.json...', 45);
        const manifestFile = await this.findFileInFolder('manifest.json', rootFolderId);
        if (!manifestFile) {
          this.app.hideBackupProgress();
          this.app.showToast('Chưa có bản sao lưu gia tăng (manifest.json) trên Drive!', 'info');
          return;
        }

        const manifest = await this.downloadJsonFile(manifestFile.id);
        this.selectiveManifest = manifest;

        const localStories = await this.app.db.getAllStories();
        const existingIds = new Set(localStories.map((s) => s.id));
        const existingHitomiIds = new Set(
          localStories.map((s) => String(s.hitomiGalleryId || '')).filter(Boolean)
        );
        const existingNames = new Set(
          localStories.map((s) => s.name?.trim().toLowerCase()).filter(Boolean)
        );

        const remoteStories = Object.values(manifest?.stories || {});
        remoteStories.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

        this.selectiveItems = remoteStories.map((item) => {
          const isLocal =
            existingIds.has(item.id) ||
            (item.hitomiGalleryId && existingHitomiIds.has(String(item.hitomiGalleryId))) ||
            (item.name && existingNames.has(item.name.trim().toLowerCase()));
          return { ...item, isLocal };
        });

        this.selectiveSelectedIds.clear();
        for (const item of this.selectiveItems) {
          if (!item.isLocal) {
            this.selectiveSelectedIds.add(item.id);
          }
        }

        this.app.hideBackupProgress();
        this.renderSelectiveRestorePanel();
      } catch (err) {
        console.error('Selective restore list error:', err);
        this.app.showToast('Lỗi mở khôi phục chọn lọc: ' + err.message, 'error');
        this.app.hideBackupProgress();
      }
    }

    renderSelectiveRestorePanel() {
      const panel = document.getElementById('gdrive-selective-panel');
      const summaryEl = document.getElementById('gdrive-selective-summary');
      const itemsEl = document.getElementById('gdrive-selective-items');
      const applyBtn = document.getElementById('gdrive-selective-apply-btn');

      if (!panel || !itemsEl) return;

      if (this.selectiveItems.length === 0) {
        this.app.showToast('Manifest trên Drive chưa có truyện nào!', 'info');
        panel.style.display = 'none';
        return;
      }

      const missingCount = this.selectiveItems.filter((it) => !it.isLocal).length;
      const selectedCount = this.selectiveSelectedIds.size;
      if (summaryEl) {
        summaryEl.textContent = `${this.selectiveItems.length} bộ trên Drive (${missingCount} bộ chưa có trên máy) • Đã chọn ${selectedCount}`;
      }
      if (applyBtn) {
        applyBtn.disabled = selectedCount === 0;
        applyBtn.textContent =
          selectedCount > 0
            ? `📥 Nạp ${selectedCount} bộ đã chọn`
            : 'Chọn ít nhất 1 bộ để nạp';
      }

      itemsEl.innerHTML = this.selectiveItems
        .map((item) => {
          const checked = this.selectiveSelectedIds.has(item.id);
          const sizeMB = item.sizeBytes ? `${(item.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : '';
          const safeIdArg = this.app.escapeHTML(String(item.id).replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
          return `
            <label class="gdrive-selective-item ${item.isLocal ? '' : 'missing'} ${checked ? 'selected' : ''}">
              <input type="checkbox" ${checked ? 'checked' : ''} onchange="app.driveSync.toggleSelectiveItem('${safeIdArg}', this.checked)">
              <div class="gdrive-selective-info">
                <div class="gdrive-selective-name">${this.app.escapeHTML(item.name)}</div>
                <div class="gdrive-selective-meta">
                  <span>🖼️ ${item.imageCount || 0} trang</span>
                  ${sizeMB ? `<span>📦 ${sizeMB}</span>` : ''}
                  ${item.isLocal ? '<span class="hitomi-duplicate-tag">✓ Đã có trên máy</span>' : ''}
                </div>
              </div>
            </label>
          `;
        })
        .join('');

      panel.style.display = 'flex';
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    toggleSelectiveItem(storyId, checked) {
      if (checked) {
        this.selectiveSelectedIds.add(storyId);
      } else {
        this.selectiveSelectedIds.delete(storyId);
      }
      this.renderSelectiveRestorePanel();
    }

    selectMissing() {
      this.selectiveSelectedIds.clear();
      for (const item of this.selectiveItems) {
        if (!item.isLocal) {
          this.selectiveSelectedIds.add(item.id);
        }
      }
      this.renderSelectiveRestorePanel();
    }

    selectAll(flag) {
      this.selectiveSelectedIds.clear();
      if (flag) {
        for (const item of this.selectiveItems) {
          this.selectiveSelectedIds.add(item.id);
        }
      }
      this.renderSelectiveRestorePanel();
    }

    async restoreSelected() {
      const selected = this.selectiveItems.filter((it) => this.selectiveSelectedIds.has(it.id));
      if (selected.length === 0) {
        this.app.showToast('Vui lòng chọn ít nhất 1 bộ truyện để khôi phục!', 'error');
        return;
      }

      try {
        const ZipStore = getZipStore();
        this.app.showBackupProgress('Đang chuẩn bị tải từ Google Drive...', 5);
        await this.app.initGoogleAuth(false);

        const rootFolderId = this._rootFolderId || (await this.getOrCreateFolder(this.getFolderName()));
        const storiesFolderId =
          this._storiesFolderId || (await this.getOrCreateFolder('stories', rootFolderId));

        const restoredIds = new Set();

        for (let i = 0; i < selected.length; i++) {
          const item = selected[i];
          const pct = Math.round(10 + (i / selected.length) * 82);
          this.app.showBackupProgress(
            `Đang tải & giải nén bộ ${i + 1}/${selected.length}: ${item.name}...`,
            pct
          );

          let fileId = item.driveFileId;
          if (!fileId) {
            const found = await this.findFileInFolder(`story_${item.id}.zip`, storiesFolderId);
            fileId = found?.id;
          }
          if (!fileId) {
            throw new Error(`Không tìm thấy gói story_${item.id}.zip trên Drive`);
          }

          const zipRes = await this.fetchWithAuthRetry(
            `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`
          );
          if (!zipRes.ok) {
            throw new Error(`Lỗi tải "${item.name}" (HTTP ${zipRes.status})`);
          }

          const arrayBuf = await zipRes.arrayBuffer();
          const zipEntries = ZipStore.parseZipBuffer(arrayBuf);

          const metaEntry = zipEntries.find((e) => e.name === 'meta.json');
          if (!metaEntry) {
            throw new Error(`Gói "${item.name}" thiếu meta.json`);
          }

          const metaText = new TextDecoder('utf-8').decode(metaEntry.data);
          const meta = JSON.parse(metaText);
          const metaByFile = new Map((meta.imagesMeta || []).map((m) => [m.fileName, m]));

          const imageRecords = [];
          const imageEntries = zipEntries
            .filter((e) => e.name !== 'meta.json')
            .sort((a, b) => a.name.localeCompare(b.name));

          for (let idx = 0; idx < imageEntries.length; idx++) {
            const entry = imageEntries[idx];
            const info = metaByFile.get(entry.name);
            const blob = new Blob([entry.data], { type: getMimeFromFilename(entry.name) });
            imageRecords.push({
              id: info?.id || this.app.generateId(),
              storyId: meta.id || item.id,
              name: info?.name || `Trang ${idx + 1}`,
              data: blob,
              order: info?.order ?? idx,
            });
          }

          const targetStoryId = meta.id || item.id;
          if (typeof this.app.db.clearStoryImages === 'function') {
            await this.app.db.clearStoryImages(targetStoryId);
          }
          await this.app.db.addImagesBatch(imageRecords, 15);

          let coverData = meta.coverData || '';
          if (!coverData && imageRecords.length > 0) {
            try {
              coverData = await this.app.generateThumbnail(imageRecords[0].data, 300, 400);
            } catch (e) {}
          }

          const storyRecord = {
            id: meta.id || item.id,
            name: meta.name || item.name,
            coverData,
            imageCount: imageRecords.length,
            hitomiGalleryId: meta.hitomiGalleryId || item.hitomiGalleryId || null,
            artists: Array.isArray(meta.artists) ? meta.artists : (item.artists || []),
            tags: Array.isArray(meta.tags) ? meta.tags : (item.tags || []),
            language: meta.language || item.language || '',
            favorite: Boolean(meta.favorite ?? item.favorite),
            favoriteUpdatedAt: meta.favoriteUpdatedAt || item.favoriteUpdatedAt || 0,
            lastReadPage: meta.lastReadPage || item.lastReadPage || 1,
            lastReadRatio: meta.lastReadRatio || item.lastReadRatio || 0,
            lastReadAt: meta.lastReadAt || item.lastReadAt || 0,
            bookmarks: Array.isArray(meta.bookmarks) ? meta.bookmarks : (item.bookmarks || []),
            createdAt: meta.createdAt || item.createdAt || Date.now(),
            updatedAt: meta.updatedAt || item.updatedAt || Date.now(),
          };

          await this.app.db.addStory(storyRecord);
          restoredIds.add(storyRecord.id);
          item.isLocal = true;
        }

        // Merge categories from manifest for restored stories
        const remoteCats = this.selectiveManifest?.categories;
        if (Array.isArray(remoteCats) && restoredIds.size > 0) {
          this.app.showBackupProgress('Đang gộp danh mục...', 94);
          const localCats = await this.app.db.getAllCategories();
          const localCatMap = new Map(localCats.map((c) => [c.name.trim().toLowerCase(), c]));

          for (const rCat of remoteCats) {
            const matchingStoryIds = (rCat.storyIds || []).filter((id) => restoredIds.has(id));
            if (matchingStoryIds.length === 0) continue;

            const existingCat = localCatMap.get(String(rCat.name || '').trim().toLowerCase());
            if (existingCat) {
              existingCat.storyIds = Array.from(
                new Set([...(existingCat.storyIds || []), ...matchingStoryIds])
              );
              existingCat.updatedAt = Date.now();
              await this.app.db.addCategory(existingCat);
            } else {
              const newCat = {
                id: rCat.id || 'cat_' + this.app.generateId(),
                name: rCat.name,
                storyIds: matchingStoryIds,
                createdAt: rCat.createdAt || Date.now(),
                updatedAt: Date.now(),
              };
              await this.app.db.addCategory(newCat);
            }
          }
        }

        this.app.showBackupProgress('Khôi phục hoàn tất!', 100);
        await this.app.loadLibrary();
        await this.app.updateStorageUI();
        this.selectMissing();
        this.app.showToast(`Đã khôi phục thành công ${restoredIds.size} bộ truyện ✓`, 'success');
        setTimeout(() => this.app.hideBackupProgress(), 1400);
      } catch (err) {
        console.error('Selective restore apply error:', err);
        this.app.showToast('Lỗi khôi phục chọn lọc: ' + err.message, 'error');
        this.app.hideBackupProgress();
      }
    }

    async runProgressSync() {
      try {
        this.app.showBackupProgress('Đang kết nối Google Drive...', 10);
        await this.app.initGoogleAuth(false);

        const rootFolderId = await this.getOrCreateFolder(this.getFolderName());
        this.app.showBackupProgress('Đang tải progress_sync.json...', 35);
        const progressFile = await this.findFileInFolder('progress_sync.json', rootFolderId);

        let remoteData = null;
        if (progressFile) {
          try {
            remoteData = await this.downloadJsonFile(progressFile.id);
          } catch (e) {
            console.warn('Could not parse progress_sync.json:', e);
          }
        }

        const localStories = await this.app.db.getAllStories();
        const localCats = await this.app.db.getAllCategories();

        const remoteStoriesMap = remoteData?.stories || {};
        const remoteByHitomi = new Map();
        const remoteByName = new Map();
        for (const rs of Object.values(remoteStoriesMap)) {
          if (rs.hitomiGalleryId) remoteByHitomi.set(String(rs.hitomiGalleryId), rs);
          if (rs.name) remoteByName.set(rs.name.trim().toLowerCase(), rs);
        }

        let updatedLocalCount = 0;
        const mergedRemoteStories = { ...remoteStoriesMap };

        for (const ls of localStories) {
          const rs =
            remoteStoriesMap[ls.id] ||
            (ls.hitomiGalleryId && remoteByHitomi.get(String(ls.hitomiGalleryId))) ||
            (ls.name && remoteByName.get(ls.name.trim().toLowerCase())) ||
            null;

          if (rs) {
            let changed = false;
            const localReadAt = ls.lastReadAt || 0;
            const remoteReadAt = rs.lastReadAt || 0;

            if (remoteReadAt > localReadAt && (rs.lastReadPage || 1) !== (ls.lastReadPage || 1)) {
              ls.lastReadPage = rs.lastReadPage || 1;
              ls.lastReadRatio = rs.lastReadRatio || 0;
              ls.lastReadAt = remoteReadAt;
              changed = true;
            }

            const unionBookmarks = Array.from(
              new Set([...(ls.bookmarks || []), ...(rs.bookmarks || [])])
            ).sort((a, b) => a - b);
            if (JSON.stringify(unionBookmarks) !== JSON.stringify(ls.bookmarks || [])) {
              ls.bookmarks = unionBookmarks;
              changed = true;
            }

            const localFavTs = ls.favoriteUpdatedAt || 0;
            const remoteFavTs = rs.favoriteUpdatedAt || 0;
            let mergedFav = Boolean(ls.favorite || rs.favorite);
            let mergedFavTs = Math.max(localFavTs, remoteFavTs);
            if (remoteFavTs > localFavTs) {
              mergedFav = Boolean(rs.favorite);
            } else if (localFavTs > remoteFavTs) {
              mergedFav = Boolean(ls.favorite);
            }
            if (mergedFav !== Boolean(ls.favorite)) {
              ls.favorite = mergedFav;
              ls.favoriteUpdatedAt = mergedFavTs;
              changed = true;
            }

            if (changed) {
              await this.app.db.addStory(ls);
              updatedLocalCount++;
            }
          }

          mergedRemoteStories[ls.id] = {
            id: ls.id,
            name: ls.name,
            hitomiGalleryId: ls.hitomiGalleryId || null,
            lastReadPage: ls.lastReadPage || 1,
            lastReadRatio: ls.lastReadRatio || 0,
            lastReadAt: ls.lastReadAt || 0,
            bookmarks: Array.isArray(ls.bookmarks) ? ls.bookmarks : [],
            favorite: Boolean(ls.favorite),
            favoriteUpdatedAt: ls.favoriteUpdatedAt || 0,
          };
        }

        // Bidirectional category merge
        this.app.showBackupProgress('Đang hợp nhất danh mục...', 65);
        const localStoryIds = new Set(localStories.map((s) => s.id));
        const localCatByName = new Map(localCats.map((c) => [c.name.trim().toLowerCase(), c]));
        const remoteCats = Array.isArray(remoteData?.categories) ? remoteData.categories : [];

        for (const rCat of remoteCats) {
          const key = String(rCat.name || '').trim().toLowerCase();
          if (!key) continue;
          const matchingIds = (rCat.storyIds || []).filter((id) => localStoryIds.has(id));
          const existing = localCatByName.get(key);
          if (existing) {
            const mergedIds = Array.from(new Set([...(existing.storyIds || []), ...matchingIds]));
            if (mergedIds.length !== (existing.storyIds || []).length) {
              existing.storyIds = mergedIds;
              existing.updatedAt = Date.now();
              await this.app.db.addCategory(existing);
            }
          } else if (matchingIds.length > 0) {
            const newCat = {
              id: rCat.id || 'cat_' + this.app.generateId(),
              name: rCat.name,
              storyIds: matchingIds,
              createdAt: rCat.createdAt || Date.now(),
              updatedAt: Date.now(),
            };
            await this.app.db.addCategory(newCat);
            localCatByName.set(key, newCat);
          }
        }

        const mergedCategories = Array.from(localCatByName.values());
        const mergedPayload = {
          app: 'KhoTruyen',
          format: 'progress-sync-v1',
          updatedAt: Date.now(),
          categories: mergedCategories.map((c) => ({
            id: c.id,
            name: c.name,
            storyIds: Array.isArray(c.storyIds) ? c.storyIds : [],
            createdAt: c.createdAt || Date.now(),
            updatedAt: c.updatedAt || Date.now(),
          })),
          stories: mergedRemoteStories,
        };

        this.app.showBackupProgress('Đang đẩy bản đồng bộ lên Drive...', 85);
        const blob = new Blob([JSON.stringify(mergedPayload)], { type: 'application/json' });
        await this.resumableUploadWithRetry(blob, {
          fileId: progressFile?.id || null,
          fileName: 'progress_sync.json',
          folderId: rootFolderId,
          mimeType: 'application/json',
        });

        await this.app.loadLibrary();
        this.app.showBackupProgress('Đồng bộ tiến độ hoàn tất ✓', 100);
        this.app.showToast(
          updatedLocalCount > 0
            ? `Đã đồng bộ & cập nhật tiến độ cho ${updatedLocalCount} truyện ✓`
            : 'Đã đồng bộ tiến độ & danh mục lên Drive ✓',
          'success'
        );
        setTimeout(() => this.app.hideBackupProgress(), 1400);
      } catch (err) {
        console.error('Progress sync error:', err);
        this.app.showToast('Lỗi đồng bộ nhanh: ' + err.message, 'error');
        this.app.hideBackupProgress();
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.DriveSyncManager = DriveSyncManager;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = DriveSyncManager;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
