/**
 * 代码版黑盒工具示例。
 * harness 只读取 meta 里的 name / description / parameters，
 * 函数内部做了什么它看不见，也不关心 —— 返回体就是一个不透明 JSON。
 */

export const meta = {
  name: 'weather_lookup',
  description: '查询指定城市的当前天气：温度、体感温度、天气现象与湿度。',
  parameters: {
    type: 'object',
    properties: {
      city: { type: 'string', description: '城市名，例如 杭州' },
      unit: { type: 'string', enum: ['c', 'f'], description: '温度单位，默认 c' },
    },
    required: ['city'],
  },
  latencyMs: [200, 500],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function weatherLookup(args = {}) {
  const city = String(args.city ?? 'unknown');

  // 假装在等上游服务
  await sleep(120 + Math.floor(Math.random() * 200));

  const celsius = 4 + Math.floor(Math.random() * 12);
  const unit = String(args.unit ?? 'c').toLowerCase();
  const temp = unit === 'f' ? Math.round(celsius * 1.8 + 32) : celsius;

  return {
    city,
    temp,
    unit: unit.toUpperCase(),
    feelsLike: temp - 2,
    condition: '多云',
    humidity: 60 + Math.floor(Math.random() * 30),
    observedAt: new Date().toISOString(),
  };
}
