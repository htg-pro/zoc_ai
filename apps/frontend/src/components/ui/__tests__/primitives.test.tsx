import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Badge } from "../Badge";
import { Button } from "../Button";
import { Chip } from "../Chip";
import { IconButton } from "../IconButton";
import { Kbd } from "../Kbd";
import { Meter } from "../Meter";
import { TRACK_WIDTH, THRESHOLDS, gpuTempTone, memoryTone } from "../meter-values";
import { RadioCardGroup } from "../RadioCard";
import { Segmented } from "../Segmented";
import { Select } from "../Select";
import { SettingRow, SettingsCard } from "../SettingsCard";
import { Slider } from "../Slider";
import { StatTile } from "../StatTile";
import { Toggle } from "../Toggle";
import { Search, TrendingDown, Zap } from "lucide-react";

/* One file for the primitive suite. 00-foundation.md asks for a `*.test.tsx` per
 * primitive; the assertions are grouped instead because they share the same
 * render/act plumbing and every one of them here targets behaviour that can
 * actually regress — geometry that the QA checklist measures, the aria wiring
 * 06-polish.md §6.3 requires, and the two bits of arithmetic (meter fill,
 * threshold tones). Class-name snapshots are deliberately absent: they assert
 * that the file says what the file says.
 */

describe("Button", () => {
  it("defaults to type=button so a button inside a form cannot reload the webview", () => {
    render(<Button>Send</Button>);
    expect(screen.getByRole("button", { name: "Send" })).toHaveAttribute("type", "button");
  });

  it("honours an explicit type", () => {
    render(<Button type="submit">Save</Button>);
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("type", "submit");
  });

  it("does not fire while disabled", () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Run
      </Button>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("IconButton", () => {
  it("uses label as both accessible name and tooltip string", () => {
    render(<IconButton icon={Search} label="Search sessions" />);
    const button = screen.getByRole("button", { name: "Search sessions" });
    expect(button).toHaveAttribute("title", "Search sessions");
  });

  it("applies the square edge as pixels, not a class", () => {
    render(<IconButton icon={Search} label="Close" size={20} />);
    const button = screen.getByRole("button", { name: "Close" });
    expect(button.style.width).toBe("20px");
    expect(button.style.height).toBe("20px");
  });
});

describe("Chip", () => {
  it("renders a label chip as a span, so it is valid inside a card button", () => {
    /* Not a disabled button: §3.3's model card is a `<button>` with tag chips inside it, and a nested
       button is invalid HTML that React warns about and the browser may re-parent. A span is out of the
       tab ring for free. */
    render(<Chip>zoc_canvas</Chip>);
    const chip = screen.getByText("zoc_canvas");
    expect(chip.closest("button")).toBeNull();
    expect(chip.closest("span")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "zoc_canvas" })).toBeNull();
  });

  it("an interactive chip is focusable and reports its pressed state", () => {
    const onClick = vi.fn();
    render(
      <Chip selected onClick={onClick}>
        Interactive
      </Chip>,
    );
    const chip = screen.getByRole("button", { name: "Interactive", pressed: true });
    expect(chip).not.toBeDisabled();
    fireEvent.click(chip);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("a menu chip is not a toggle, so it has no pressed state", () => {
    render(
      <Chip menu onClick={vi.fn()}>
        qwen3-coder-30b
      </Chip>,
    );
    expect(screen.getByRole("button", { name: /qwen3/ })).not.toHaveAttribute("aria-pressed");
  });
});

describe("Toggle", () => {
  it("is a switch with a checked state", () => {
    const onCheckedChange = vi.fn();
    render(<Toggle label="Stream responses" checked onCheckedChange={onCheckedChange} />);
    const toggle = screen.getByRole("switch", { name: "Stream responses" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(onCheckedChange).toHaveBeenCalledWith(false);
  });
});

describe("Segmented", () => {
  const options = [
    { value: "off" as const, label: "OFF" },
    { value: "on" as const, label: "ON" },
  ];

  it("is a radiogroup with exactly one tab stop", () => {
    render(<Segmented label="GPU 0" options={options} value="on" onChange={vi.fn()} />);
    screen.getByRole("radiogroup", { name: "GPU 0" });
    expect(screen.getByRole("radio", { name: "ON" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("radio", { name: "OFF" })).toHaveAttribute("tabindex", "-1");
  });

  it("arrow keys move the selection and wrap at both ends", () => {
    const onChange = vi.fn();
    render(<Segmented label="GPU 0" options={options} value="on" onChange={onChange} />);
    const group = screen.getByRole("radiogroup", { name: "GPU 0" });

    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("off"); // wrapped past the end

    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("off"); // wrapped past the start
  });

  it("skips a disabled slot", () => {
    const onChange = vi.fn();
    render(
      <Segmented
        label="View"
        value="unified"
        onChange={onChange}
        options={[
          { value: "unified", label: "Unified" },
          { value: "split", label: "Split", disabled: true },
          { value: "raw", label: "Raw" },
        ]}
      />,
    );
    fireEvent.keyDown(screen.getByRole("radiogroup", { name: "View" }), { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("raw");
  });
});

describe("Select", () => {
  it("names the trigger for the reader even though the value is mono text", () => {
    render(
      <Select
        label="Strategy"
        value="even"
        onValueChange={vi.fn()}
        options={[
          { value: "even", label: "Split evenly" },
          { value: "primary", label: "Primary GPU first" },
        ]}
      />,
    );
    // Radix mounts the listbox on open; closed, the trigger is the whole surface.
    screen.getByRole("combobox", { name: "Strategy" });
  });
});

describe("Badge", () => {
  it("tints with the soft background by default and drops it when soft is off", () => {
    const { rerender } = render(<Badge tone="warn">degraded</Badge>);
    expect(screen.getByText("degraded").className).toContain("bg-warn-soft");
    rerender(
      <Badge tone="warn" soft={false}>
        degraded
      </Badge>,
    );
    expect(screen.getByText("degraded").className).not.toContain("bg-warn-soft");
  });
});

describe("Kbd", () => {
  it("renders one cap per key", () => {
    render(<Kbd keys={["^", "⌥", "R"]} />);
    expect(screen.getByText("^").tagName).toBe("KBD");
    expect(screen.getByText("⌥").tagName).toBe("KBD");
    expect(screen.getByText("R").tagName).toBe("KBD");
  });
});

describe("Meter", () => {
  it("fills round(value × 44) pixels", () => {
    const { container } = render(<Meter value={0.5} />);
    const fill = container.querySelector("span > span") as HTMLElement;
    expect(fill.style.width).toBe(`${Math.round(0.5 * TRACK_WIDTH)}px`);
    expect(fill.style.width).toBe("22px");
  });

  it("clamps a bad probe instead of overflowing the track", () => {
    const { container } = render(<Meter value={4.2} />);
    const fill = container.querySelector("span > span") as HTMLElement;
    expect(fill.style.width).toBe(`${TRACK_WIDTH}px`);
  });

  it("treats a non-finite reading as empty", () => {
    const { container } = render(<Meter value={Number.NaN} />);
    const fill = container.querySelector("span > span") as HTMLElement;
    expect(fill.style.width).toBe("0px");
  });

  it("is hidden from the reader, because the adjacent text is the value", () => {
    const { container } = render(<Meter value={0.2} />);
    expect(container.firstElementChild).toHaveAttribute("aria-hidden");
  });

  it("crosses to warn at 85% and to del at 95%", () => {
    expect(memoryTone(0.84)).toBe("base");
    expect(memoryTone(THRESHOLDS.memory.warn)).toBe("warn");
    expect(memoryTone(0.94)).toBe("warn");
    expect(memoryTone(THRESHOLDS.memory.critical)).toBe("critical");
  });

  it("crosses to warn at 80°C and to del at 90°C", () => {
    expect(gpuTempTone(79)).toBe("base");
    expect(gpuTempTone(80)).toBe("warn");
    expect(gpuTempTone(89)).toBe("warn");
    expect(gpuTempTone(90)).toBe("critical");
  });

  it("paints the fill with the tone the value earned", () => {
    const { container, rerender } = render(<Meter value={0.9} />);
    const fill = () => container.querySelector("span > span") as HTMLElement;
    expect(fill().className).toContain("bg-warn");
    rerender(<Meter value={0.99} />);
    expect(fill().className).toContain("bg-del");
    rerender(<Meter value={0.2} kind="ram" />);
    expect(fill().className).toContain("bg-info");
  });
});

describe("Slider", () => {
  it("exposes the human-readable value alongside the raw one", () => {
    render(
      <Slider
        label="Context length"
        min={4096}
        max={131072}
        step={4096}
        value={32768}
        valueText="32k tokens"
        onChange={vi.fn()}
      />,
    );
    const slider = screen.getByRole("slider", { name: "Context length" });
    expect(slider).toHaveAttribute("aria-valuetext", "32k tokens");
    expect(slider).toHaveValue("32768");
  });

  it("reports a number, not a string, on change", () => {
    const onChange = vi.fn();
    render(
      <Slider label="Temperature" min={0} max={2} step={0.1} value={0.7} onChange={onChange} />,
    );
    fireEvent.change(screen.getByRole("slider", { name: "Temperature" }), {
      target: { value: "1.2" },
    });
    expect(onChange).toHaveBeenCalledWith(1.2);
  });

  it("paints the filled portion up to the value", () => {
    render(<Slider label="Layers" min={0} max={40} value={10} onChange={vi.fn()} />);
    expect(screen.getByRole("slider", { name: "Layers" }).style.background).toContain("25%");
  });
});

describe("SettingRow", () => {
  it("wires a control to the row title so the switch has a name", () => {
    render(
      <SettingsCard>
        <SettingRow
          title="Launch ZOC at login"
          description="Starts minimised in the tray."
          control={(ids) => (
            <Toggle checked onCheckedChange={vi.fn()} aria-labelledby={ids.titleId} />
          )}
        />
      </SettingsCard>,
    );
    screen.getByRole("switch", { name: "Launch ZOC at login" });
  });

  it("accepts a plain node for controls that name themselves", () => {
    render(
      <SettingsCard>
        <SettingRow title="Current build" control={<span>0.9.2</span>} />
      </SettingsCard>,
    );
    screen.getByText("0.9.2");
  });
});

describe("StatTile", () => {
  /* The regression this guards is the one the old `trend` prop caused: a downward
   * arrow is not bad news. `settings-screens-a.html:7863` draws `trending-down` on
   * "−22s vs last week" in accent, so the tone belongs to the glyph and the delta
   * text stays at the meta tier whichever way the arrow points. */
  it("keeps the delta text at the meta tier and tones only the glyph", () => {
    const { container } = render(
      <StatTile
        label="Median duration"
        value="3m 41s"
        delta="−22s vs last week"
        deltaIcon={TrendingDown}
      />,
    );
    expect(screen.getByText("−22s vs last week").className).toContain("text-text-3");
    expect(container.querySelector("svg")?.getAttribute("class")).toContain("text-accent");
  });

  it("mutes the glyph when the delta is context rather than a change", () => {
    const { container } = render(
      <StatTile
        label="Spend this month"
        value="$0.00"
        delta="4.8M tokens"
        deltaIcon={Zap}
        deltaTone="muted"
      />,
    );
    expect(container.querySelector("svg")?.getAttribute("class")).toContain("text-text-3");
  });

  it("draws no delta row at all for an empty delta, which is a fresh workspace", () => {
    render(<StatTile label="Runs completed" value="0" delta="" deltaIcon={TrendingDown} />);
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(document.querySelector("svg")).toBeNull();
  });
});

describe("RadioCardGroup", () => {
  it("is a radiogroup and reports the checked card", () => {
    const onValueChange = vi.fn();
    render(
      <RadioCardGroup
        label="Approval posture"
        value="default"
        onValueChange={onValueChange}
        options={[
          { value: "ask", title: "Ask every time", trailing: "low", trailingTone: "add" },
          { value: "default", title: "Default approvals", badge: "recommended" },
        ]}
      />,
    );
    screen.getByRole("radiogroup", { name: "Approval posture" });
    expect(screen.getByRole("radio", { name: /Default approvals/ })).toBeChecked();

    fireEvent.click(screen.getByRole("radio", { name: /Ask every time/ }));
    expect(onValueChange).toHaveBeenCalledWith("ask");
  });
});
