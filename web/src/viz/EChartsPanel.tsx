import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';

interface EChartsPanelProps {
  option: Record<string, unknown>;
  theme: 'dark' | 'light';
  height?: string;
  onPointClick?: (params: unknown) => void;
}

export default function EChartsPanel({ option, theme, height = '300px', onPointClick }: EChartsPanelProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    if (onPointClick) {
      chart.on('click', (p) => onPointClick(p));
    }
    const ro = new ResizeObserver(() => {
      try { chart.resize(); } catch {}
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, [onPointClick]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const textColor = theme === 'dark' ? '#a1a1aa' : '#52525b';
    const splitLine = theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.08)';
    chart.setOption({
      backgroundColor: 'transparent',
      textStyle: { color: textColor, fontFamily: 'Inter, system-ui, sans-serif' },
      tooltip: {
        backgroundColor: theme === 'dark' ? '#18181c' : '#ffffff',
        borderColor: splitLine,
        textStyle: { color: theme === 'dark' ? '#f4f4f5' : '#09090b', fontSize: 12 },
      },
      ...option,
    }, true);
  }, [option, theme]);

  return <div ref={hostRef} style={{ height }} className="w-full" />;
}
