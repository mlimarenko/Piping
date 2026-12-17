import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { changeAppLanguage } from "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import ru from "@/shared/i18n/locales/ru";
import OperatorArgsForm from "./OperatorArgsForm";

beforeEach(async () => { await changeAppLanguage("en"); });

describe("mapping argument fields", () => {
  it.each(["trim", "lower", "upper", "mac_normalize", "ipv4_prefix_canonical"] as const)(
    "%s keeps the associated field label, argument updates and readonly state", operator => {
      const onChange = vi.fn();
      const { rerender } = render(<OperatorArgsForm operator={operator} args={{ field: "name", retained: true }} onChange={onChange} />);
      const input = screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.fieldPath) });
      expect(input).toHaveValue("name");
      fireEvent.change(input, { target: { value: "device.name" } });
      expect(onChange).toHaveBeenCalledWith({ field: "device.name", retained: true });
      rerender(<OperatorArgsForm operator={operator} args={{ field: "device.name" }} onChange={onChange} disabled />);
      expect(input).toBeDisabled();
    },
  );

  it("keeps split-index fields labelled and updates only the selected argument", () => {
    const onChange = vi.fn();
    const args = { field: "name", separator: "-", index: 0 };
    render(<OperatorArgsForm operator="split_index" args={args} onChange={onChange} />);
    fireEvent.change(screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.separator) }), { target: { value: "/" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...args, separator: "/" });
    fireEvent.change(screen.getByRole("spinbutton", { name: en.sync.mapping.args.index }), { target: { value: "2" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...args, index: 2 });
  });
});

describe("date_format argument pair", () => {
  it("labels input and output formats separately and updates only the edited one", () => {
    const onChange = vi.fn();
    const args = { field: "created_at", fmt_in: "%Y-%m-%d", fmt_out: "%d.%m.%Y" };
    const { rerender } = render(<OperatorArgsForm operator="date_format" args={args} onChange={onChange} />);
    const input = screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.inputFormat) });
    const output = screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.outputFormat) });
    expect(input).toHaveValue("%Y-%m-%d");
    expect(output).toHaveValue("%d.%m.%Y");
    expect(input).not.toBe(output);

    fireEvent.change(input, { target: { value: "%Y/%m/%d" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...args, fmt_in: "%Y/%m/%d" });
    rerender(<OperatorArgsForm operator="date_format" args={{ ...args, fmt_in: "%Y/%m/%d" }} onChange={onChange} />);
    fireEvent.change(output, { target: { value: "%Y-%m-%d" } });
    expect(onChange).toHaveBeenLastCalledWith({ field: "created_at", fmt_in: "%Y/%m/%d", fmt_out: "%Y-%m-%d" });
    expect(input).toHaveValue("%Y/%m/%d");
  });

  it("shows only stored formats and does not patch when opened", () => {
    const onChange = vi.fn();
    render(<OperatorArgsForm operator="date_format" args={{ field: "created_at", fmt_in: "%Y-%m-%d" }} onChange={onChange} />);
    expect(screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.inputFormat) })).toHaveValue("%Y-%m-%d");
    expect(screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.outputFormat) })).toHaveValue("");
    expect(screen.queryByDisplayValue("%Y-%m-%dT%H:%M:%SZ")).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("uses the localized required message for blank masks and a segmentless path without trimming", async () => {
    await changeAppLanguage("ru");
    const onChange = vi.fn();
    const { rerender } = render(
      <OperatorArgsForm operator="date_format" args={{ field: " . ", fmt_in: "   ", fmt_out: "" }} onChange={onChange} />,
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(3);
    for (const alert of alerts) expect(alert).toHaveTextContent(ru.required);

    rerender(
      <OperatorArgsForm
        operator="date_format"
        args={{ field: " name ", fmt_in: " %Y-%m-%d ", fmt_out: "%d.%m.%Y" }}
        onChange={onChange}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: new RegExp(ru.sync.mapping.args.inputFormat) }), {
      target: { value: " %Y/%m/%d " },
    });
    expect(onChange).toHaveBeenLastCalledWith({ field: " name ", fmt_in: " %Y/%m/%d ", fmt_out: "%d.%m.%Y" });
  });

  it("keeps disabled state and binds two simultaneously open slots to their own controls", () => {
    const { rerender } = render(
      <>
        <OperatorArgsForm operator="date_format" args={{ field: "created_at", fmt_in: "%Y-%m-%d", fmt_out: "%d.%m.%Y" }} onChange={() => {}} />
        <OperatorArgsForm operator="date_format" args={{ field: "updated_at", fmt_in: "%d/%m/%Y", fmt_out: "%Y-%m-%d" }} onChange={() => {}} />
      </>,
    );
    const inputs = screen.getAllByRole("textbox", { name: new RegExp(en.sync.mapping.args.inputFormat) });
    const outputs = screen.getAllByRole("textbox", { name: new RegExp(en.sync.mapping.args.outputFormat) });
    expect(inputs).toHaveLength(2);
    expect(outputs).toHaveLength(2);
    expect(new Set([...inputs, ...outputs].map((input) => input.id)).size).toBe(4);
    expect(inputs[0]).toHaveValue("%Y-%m-%d");
    expect(inputs[1]).toHaveValue("%d/%m/%Y");
    expect(outputs[0]).toHaveValue("%d.%m.%Y");
    expect(outputs[1]).toHaveValue("%Y-%m-%d");

    rerender(
      <OperatorArgsForm operator="date_format" args={{ field: "created_at", fmt_in: "%Y-%m-%d", fmt_out: "%d.%m.%Y" }} onChange={() => {}} disabled />,
    );
    expect(screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.inputFormat) })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: new RegExp(en.sync.mapping.args.outputFormat) })).toBeDisabled();
  });

  it("renders both format labels in Russian", async () => {
    await changeAppLanguage("ru");
    render(
      <OperatorArgsForm
        operator="date_format"
        args={{ field: "created_at", fmt_in: "%Y-%m-%d", fmt_out: "%d.%m.%Y" }}
        onChange={() => {}}
      />,
    );
    expect(screen.getByRole("textbox", { name: new RegExp(ru.sync.mapping.args.inputFormat) })).toHaveValue("%Y-%m-%d");
    expect(screen.getByRole("textbox", { name: new RegExp(ru.sync.mapping.args.outputFormat) })).toHaveValue("%d.%m.%Y");
  });
});

describe("literal argument typing", () => {
  it("commits a real JSON number, boolean and null and refuses inexact input", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <OperatorArgsForm operator="literal" args={{ value: "42", value_type: "string" }} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "number" }));
    expect(onChange).toHaveBeenLastCalledWith({ value: 42, value_type: "number" });

    onChange.mockClear();
    rerender(<OperatorArgsForm operator="literal" args={{ value: 42, value_type: "number" }} onChange={onChange} />);
    fireEvent.change(screen.getByRole("textbox", { name: /value/i }), {
      target: { value: "9007199254740991.1" },
    });
    // Invalid numeric text stays in the draft as text so the editor can block
    // Save; it is never committed as a rounded number.
    expect(onChange).toHaveBeenLastCalledWith({ value: "9007199254740991.1", value_type: "number" });
    rerender(<OperatorArgsForm operator="literal" args={{ value: "9007199254740991.1", value_type: "number" }} onChange={onChange} />);
    expect(screen.getByText(en.sync.mapping.args.numberExactRequired)).toBeInTheDocument();

    rerender(<OperatorArgsForm operator="literal" args={{ value: "true", value_type: "string" }} onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "boolean" }));
    expect(onChange).toHaveBeenLastCalledWith({ value: true, value_type: "boolean" });

    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "null" }));
    expect(onChange).toHaveBeenLastCalledWith({ value: null, value_type: "null" });
  });

  it("refuses a boolean switch when the current text is not true or false", () => {
    const onChange = vi.fn();
    render(<OperatorArgsForm operator="literal" args={{ value: "yes", value_type: "string" }} onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "boolean" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText(en.sync.mapping.args.booleanValueRequired)).toBeInTheDocument();
  });
});
