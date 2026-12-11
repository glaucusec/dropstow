import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";

export interface OrderActivityPoint {
  day: string;
  orders: number;
  review: number;
}

const chartConfig = {
  orders: { label: "Orders imported", color: "var(--chart-orders)" },
  review: { label: "Currently in review", color: "var(--chart-review)" },
} satisfies ChartConfig;

const dayLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
function formatDay(day: string) {
  return dayLabel.format(new Date(`${day}T00:00:00Z`));
}

export default function OrderActivityChart({ series }: { series: OrderActivityPoint[] }) {
  return (
    <ChartContainer config={chartConfig} className="aspect-auto h-64 w-full" aria-label="Daily imported orders and orders currently in review, in UTC">
      <LineChart accessibilityLayer data={series} margin={{ top: 8, right: 10, left: 0, bottom: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="4 4" />
        <XAxis dataKey="day" tickFormatter={formatDay} tickLine={false} axisLine={false} tickMargin={10} minTickGap={28} />
        <YAxis allowDecimals={false} tickLine={false} axisLine={false} width={32} domain={[0, (max: number) => Math.max(max, 2)]} />
        <ChartTooltip content={<ChartTooltipContent labelFormatter={(day) => typeof day === "string" ? formatDay(day) : day} />} />
        <ChartLegend content={<ChartLegendContent />} />
        <Line dataKey="orders" type="linear" stroke="var(--color-orders)" strokeWidth={2} dot={false} isAnimationActive={false} />
        <Line dataKey="review" type="linear" stroke="var(--color-review)" strokeWidth={2} strokeDasharray="4 4" dot={false} isAnimationActive={false} />
      </LineChart>
    </ChartContainer>
  );
}
