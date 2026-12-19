import { redactLogText } from "../platform/adapter.js";
import type { TaskService } from "../service/task-service.js";

export type DailyBriefing = "weather" | "work";

export function dailyBriefingGuide(): string {
  return [
    "- 用户明确要求定时安排时先用 timo_list_timers 查重，每项分别调用 timo_set_timer，收到成功回执才说明已安排，并按服务本地时区说明下次时间。回执如有 warning 必须提醒用户。不能把讨论举例当作交办。",
    "- 例如每天 10 点天气用 kind=schedule、dailyBriefing=weather、city=用户明确指定的城市、cronExpr='0 10 * * *'、name=天气预报、prompt=今日天气。缺城市先询问，不根据位置、时区猜测。说明仅供个人非商业使用，查询时会向 Open-Meteo 发送城市名和该城市公开坐标。",
    "- 每天 10:30 工作简报用 kind=schedule、dailyBriefing=work、cronExpr='30 10 * * *'、name=工作简报、prompt=汇总 Timo 任务和待我处理。只覆盖 Timo 内部数据，邮件、会议等未连接来源应说明缺口。其他时间按用户要求调整。缺一项信息不影响安排另一项明确日程。",
  ].join("\n");
}

export function parseDailyBriefing(kind: unknown, city: unknown): { dailyBriefing?: DailyBriefing; city?: string } {
  if (kind === undefined) return {};
  if (kind === "work") return { dailyBriefing: kind };
  if (kind !== "weather") throw new Error("请选择天气或工作简报。");
  const place = typeof city === "string" ? city.trim().replace(/ *[,，] */gu, ", ") : "";
  if (!/^[\p{L}\p{M} ,.'-]{2,64}$/u.test(place) || !/\p{L}{2}/u.test(place)) {
    throw new Error("请填写要查询天气的城市，例如上海。");
  }
  return { dailyBriefing: kind, city: place };
}

function plain(value: string): string {
  return redactLogText(value).text.replace(/\s+/g, " ").slice(0, 100).replace(/[\\`*_{}[\]()<>#!|~]/g, "\\$&");
}

export function workBriefing(service: TaskService): string {
  const inbox = service.listInbox();
  const tasks = service.listTasks(10, undefined, { archived: "exclude" });
  return [
    "**待我处理**",
    ...(inbox.length ? inbox.slice(0, 5).map(item => `- ${plain(item.title)} · ${plain(item.summary)}`) : ["暂无待处理事项。"]),
    ...(inbox.length > 5 ? [`另有 ${inbox.length - 5} 项，可在待我处理中查看。`] : []),
    "", "**近期工作**",
    ...(tasks.length ? tasks.map(task => `- ${plain(task.title)} · ${plain(task.progress.current)}`) : ["暂无可汇总的任务。"]),
    "", "来源为 Timo 待我处理和最近 10 个未归档任务，不包含外部邮件或日历。",
  ].join("\n");
}

type Location = { name: string; latitude: number; longitude: number; feature_code?: string; admin1?: string; country?: string };
type Forecast = { timezone?: string; daily?: { time?: string[]; temperature_2m_min?: number[]; temperature_2m_max?: number[]; precipitation_probability_max?: number[] } };

export function locationQuery(city: string) {
  // GeoNames may resolve 上海市 to a small town in Illinois. Search the
  // base name while preserving the user’s explicit province or country.
  return city.replace(/市(?=\s*(,|$))/u, "");
}

export async function weatherBriefing(city: string, fetcher = fetch, stillRequested = () => true): Promise<string> {
  const signal = AbortSignal.timeout(12_000);
  const query = async (url: URL) => {
    const response = await fetcher(url, { signal, redirect: "error" });
    if (!response.ok) throw new Error("weather unavailable");
    return response.json();
  };
  try {
    const search = new URL("https://geocoding-api.open-meteo.com/v1/search");
    const name = locationQuery(city);
    const language = /\p{Script=Han}/u.test(city) ? "zh" : "en";
    search.search = new URLSearchParams({ name, count: "10", language }).toString();
    const { results = [] } = await query(search) as { results?: Location[] };
    const canonical = (s: string) => s.trim().toLowerCase().replace(/市$/, "");
    const [target, ...regions] = name.split(",").map(canonical);
    const matches = results.filter(r => canonical(r.name) === target &&
      regions.every(region => [r.admin1, r.country].some(value => value && canonical(value) === region)));
    const capitals = matches.filter(r => /^PPL(?:A\d?|C)$/.test(r.feature_code ?? ""));
    const location = matches.length === 1 ? matches[0] : capitals.length === 1 ? capitals[0] : undefined;
    if (!location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) ||
        Math.abs(location.latitude) > 90 || Math.abs(location.longitude) > 180) {
      return `无法唯一确定「${city}」的位置，请用城市和省份或国家重新安排，例如 Paris, France。地点来源 [GeoNames](https://www.geonames.org/)。`;
    }
    if (!stillRequested()) throw new Error("briefing cancelled");
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.search = new URLSearchParams({
      latitude: String(location.latitude), longitude: String(location.longitude), forecast_days: "1", timezone: "auto",
      daily: "temperature_2m_min,temperature_2m_max,precipitation_probability_max",
    }).toString();
    const { daily, timezone } = await query(url) as Forecast;
    const day = daily?.time?.[0];
    const low = daily?.temperature_2m_min?.[0];
    const high = daily?.temperature_2m_max?.[0];
    const rain = daily?.precipitation_probability_max?.[0];
    if (!timezone || day !== new Date().toLocaleDateString("sv-SE", { timeZone: timezone }) ||
        !Number.isFinite(low) || !Number.isFinite(high) || low! > high!) throw new Error("missing forecast");
    const precipitation = Number.isFinite(rain) && rain! >= 0 && rain! <= 100 ? `最高降水概率 ${rain}%` : "暂无降水概率数据";
    const label = [location.name, location.admin1, location.country].filter(Boolean).join(" · ");
    return `**${plain(label)}**（${day} 当地）\n\n气温 ${low}–${high} °C，${precipitation}。\n\n天气数据 [Open-Meteo](https://open-meteo.com/) · 地点 [GeoNames](https://www.geonames.org/)`;
  } catch {
    return `暂时无法从 [Open-Meteo](https://open-meteo.com/) 获取「${city}」当日有效预报。可稍后在自动跟进中手动重试。`;
  }
}
