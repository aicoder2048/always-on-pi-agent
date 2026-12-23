import { CustomEditor } from "@earendil-works/pi-coding-agent";

type EditorOptions = ConstructorParameters<typeof CustomEditor>[3] & {
  /** 有参数可补全的一级命令，不含 `/aoa:`。 */
  completing?(): readonly string[];
};

export class CommandEditor extends CustomEditor {
  readonly #completing: () => readonly string[];
  constructor(
    tui: ConstructorParameters<typeof CustomEditor>[0],
    theme: ConstructorParameters<typeof CustomEditor>[1],
    keybindings: ConstructorParameters<typeof CustomEditor>[2],
    { completing = () => [], ...options }: EditorOptions = {},
  ) {
    super(tui, theme, keybindings, options);
    this.#completing = completing;
  }
  override handleInput(data: string) {
    const before = this.getText();
    super.handleInput(data);
    if (this.isShowingAutocomplete()) return;

    const text = this.getText();
    if (text === before || this.getCursor().col !== text.length) return;
    // 每打完一级就列出下一级，最多三级。
    const names = this.#completing().join("|");
    if (names && new RegExp(`^/aoa:(?:${names})(?: [\\w-]+){0,2} $`).test(text)) this["tryTriggerAutocomplete"]();
  }
}
