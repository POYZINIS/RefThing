import { useDrawTool } from '@/draw/drawTool';
import { STROKE_COLORS, STROKE_WIDTHS, type StrokeDash, type StrokeStyle } from '@/draw/strokes';
import { Icon, type IconName } from '@/ui/Icon';

const ENDS: {
  label: string;
  icon: IconName;
  start: StrokeStyle['start'];
  end: StrokeStyle['end'];
}[] = [
  { label: 'Line', icon: 'line', start: 'none', end: 'none' },
  { label: 'Arrow', icon: 'lineArrow', start: 'none', end: 'arrow' },
  { label: 'Arrow at both ends', icon: 'lineBoth', start: 'arrow', end: 'arrow' },
];
const DASHES: { label: string; dash: StrokeDash }[] = [
  { label: 'Solid', dash: 'solid' },
  { label: 'Dashed', dash: 'dashed' },
  { label: 'Dotted', dash: 'dotted' },
];

/**
 * The draw tool's options, while it is on: what the next line is (a line,
 * an arrow, both ends), its dash, width and colour, and whether drawing is
 * smoothed (on by default). Every line keeps its own look afterwards — its
 * right-click menu changes it.
 */
export function DrawToolbar({
  wheelColor,
  onDone,
}: {
  /** The colour wheel's colour, offered too when there is a wheel. */
  wheelColor: string | null;
  onDone: () => void;
}) {
  const style = useDrawTool((state) => state.style);
  const setStyle = useDrawTool((state) => state.setStyle);
  const colors = [
    ...STROKE_COLORS,
    ...(wheelColor && !STROKE_COLORS.includes(wheelColor) ? [wheelColor] : []),
  ];
  return (
    <div className="draw-toolbar control-group" role="toolbar" aria-label="Draw">
      {ENDS.map((choice) => (
        <button
          key={choice.label}
          className="icon-button"
          type="button"
          aria-label={choice.label}
          title={choice.label}
          aria-pressed={style.start === choice.start && style.end === choice.end}
          onClick={() => setStyle({ start: choice.start, end: choice.end })}
        >
          <Icon name={choice.icon} />
        </button>
      ))}
      <span className="chrome-divider" />
      {DASHES.map((choice) => (
        <button
          key={choice.dash}
          className="icon-button"
          type="button"
          aria-label={choice.label}
          title={choice.label}
          aria-pressed={style.dash === choice.dash}
          onClick={() => setStyle({ dash: choice.dash })}
        >
          <span className="line-sample" data-dash={choice.dash} />
        </button>
      ))}
      <span className="chrome-divider" />
      {(Object.entries(STROKE_WIDTHS) as [string, number][]).map(([name, width]) => (
        <button
          key={name}
          className="icon-button"
          type="button"
          aria-label={`${name[0]?.toUpperCase()}${name.slice(1)} line`}
          title={`${name[0]?.toUpperCase()}${name.slice(1)}`}
          aria-pressed={style.width === width}
          onClick={() => setStyle({ width })}
        >
          <span className="line-sample" style={{ borderTopWidth: Math.max(1, width / 2) + 0.5 }} />
        </button>
      ))}
      <span className="chrome-divider" />
      <button
        className="draw-swatch ink"
        type="button"
        aria-label="Ink"
        title="Ink (follows the theme)"
        aria-pressed={style.color === null}
        onClick={() => setStyle({ color: null })}
      />
      {colors.map((color) => (
        <button
          key={color}
          className="draw-swatch"
          type="button"
          aria-label={color === wheelColor ? `Wheel color ${color}` : color}
          title={color === wheelColor ? 'The colour wheel’s colour' : color.toUpperCase()}
          aria-pressed={style.color === color}
          style={{ background: color }}
          onClick={() => setStyle({ color })}
        />
      ))}
      <span className="chrome-divider" />
      <button
        className="icon-button"
        type="button"
        aria-label="Smooth"
        title="Smooth what you draw (a nearly straight line comes out straight)"
        aria-pressed={style.smooth}
        onClick={() => setStyle({ smooth: !style.smooth })}
      >
        <Icon name="smooth" />
      </button>
      <button
        className="icon-button"
        type="button"
        aria-label="Done drawing"
        title="Done (Esc)"
        onClick={onDone}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}
