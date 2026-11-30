import { useState } from 'react';
import { Excalidraw, serializeAsJSON } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import { Save } from 'lucide-react';
import { toast } from 'sonner';
import { apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';

interface WhiteboardCanvasProps {
  theme: 'dark' | 'light';
  lang: Lang;
  roomId?: string;
  onSaved?: () => void;
}

export default function WhiteboardCanvas({ theme, lang, roomId = 'room_default', onSaved }: WhiteboardCanvasProps) {
  const [api, setApi] = useState<{
    getSceneElements: () => readonly unknown[];
    getAppState: () => Record<string, unknown>;
    getFiles: () => Record<string, unknown>;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const saveSnapshot = async () => {
    if (!api) return;
    setSaving(true);
    try {
      const json = serializeAsJSON(
        api.getSceneElements() as never,
        api.getAppState() as never,
        api.getFiles() as never,
        'local',
      );
      const byteLen = new TextEncoder().encode(json).length;
      const MAX_VAULT_BYTES = 256 * 1024;
      const fileName = `whiteboard-${roomId}-${Date.now()}.excalidraw`;
      if (byteLen > MAX_VAULT_BYTES) {
        const blob = new Blob([json], { type: 'application/json' });
        const blobUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(blobUrl);
        toast.warning(tr(
          lang,
          `Whiteboard (${Math.round(byteLen / 1024)} KB) exceeds 256 KB vault cap; exported intact locally as ${fileName}.`,
          `白板内容 (${Math.round(byteLen / 1024)} KB) 超出仓库 256 KB 上限，已完整导出为本地文件避免截断损坏。`,
        ));
        return;
      }
      await apiPost('/api/artifacts/put', {
        name: `${fileName}.json`,
        room_id: roomId,
        mime_type: 'application/json',
        content: json,
      });
      toast.success(tr(lang, 'Whiteboard saved to Artifact Vault', '白板草图已完整存入 Artifact Vault'));
      onSaved?.();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="text-[var(--text-secondary)]">
          {tr(lang, 'Offline Excalidraw canvas — assets loaded strictly from localhost', '离线 Excalidraw 架构白板（零外部 CDN 请求）')}
        </span>
        <button
          type="button"
          disabled={saving || !api}
          onClick={saveSnapshot}
          className="btn-press flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
        >
          <Save className="w-3.5 h-3.5" />
          {saving ? '...' : tr(lang, 'Save to Artifact Vault', '保存白板到仓库')}
        </button>
      </div>
      <div className="h-[480px] w-full rounded-xl overflow-hidden border border-[var(--border-hairline)]">
        <Excalidraw
          excalidrawAPI={(inst) => setApi(inst as never)}
          theme={theme}
          langCode={lang === 'zh' ? 'zh-CN' : 'en'}
        />
      </div>
    </div>
  );
}
