/** 以裝置當地時區取得 YYYY-MM-DD，避免 UTC 造成清晨日期少一天。 */
export function localToday(now = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
