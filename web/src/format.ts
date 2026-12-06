export function usd(n: number): string {
  if (n === 0) return "$0.00";
  return `$${Math.abs(n) < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
}
export function num(n: number): string {
  return n.toLocaleString("en-US");
}
export function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour12: false });
}
export function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}
