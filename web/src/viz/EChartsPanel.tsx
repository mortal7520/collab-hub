import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';

interface EChartsPanelProps {
  option: Record<string, unknown>;
  theme: 'dark' | 'light';
  height?: string;
  onPointClick?: (params: unknown) => void;
}

export default function EChartsPanel({ option, theme, height = '280px', onPointClick }: EChartsPanelProps) {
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
    const textColor = theme === 'dark' ? '#c7c1b6' : '#4d4b46';
    const borderCol = theme === 'dark' ? '#2e2a24' : '#e6e1d7';
    chart.setOption({
      backgroundColor: 'transparent',
      textStyle: {
        color: textColor,
        fontFamily: '-apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Microsoft YaHei UI", sans-serif',
      },
      tooltip: {
        backgroundColor: theme === 'dark' ? '#24211e' : '#ffffff',
        borderColor: borderCol,
        textStyle: { color: theme === 'dark' ? '#f4f1ea' : '#141413', fontSize: 12 },
      },
      ...option,
    }, true);
  }, [option, theme]);

  return <div ref={hostRef} style={{ height }} className="w-full" />;
}
