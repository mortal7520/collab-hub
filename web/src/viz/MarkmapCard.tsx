import { useEffect, useRef } from 'react';
import { Transformer } from 'markmap-lib';
import { Markmap } from 'markmap-view';

const transformer = new Transformer();

interface MarkmapCardProps {
  markdown: string;
  height?: string;
}

export default function MarkmapCard({ markdown, height = '280px' }: MarkmapCardProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const mmRef = useRef<Markmap | null>(null);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    mmRef.current = Markmap.create(el, { autoFit: true, duration: 180 });
    return () => {
      mmRef.current?.destroy();
      mmRef.current = null;
    };
  }, []);

  useEffect(() => {
    const mm = mmRef.current;
    if (!mm) return;
    const safeMd = String(markdown || '# Empty')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const { root } = transformer.transform(safeMd);
    mm.setData(root);
    mm.fit();
  }, [markdown]);

  return (
    <div style={{ height }} className="w-full rounded-2xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden">
      <svg
        ref={svgRef}
        style={{ color: 'var(--text-primary)' }}
        className="w-full h-full text-xs [&_div]:text-[var(--text-primary)]"
      />
    </div>
  );
}
