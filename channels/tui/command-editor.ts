import { CustomEditor } from "@earendil-works/pi-coding-agent";

const core = String.raw`agent(?: (?:main|worker))?|goals(?: (?:pause|resume|cancel|grant|revoke|accept|reject))?|memory|thread|inbox|approvals(?: (?:approve|deny))?|outbox`;

type EditorOptions = ConstructorParameters<typeof CustomEditor>[3] & {
  /** 有参数可补全的应用命令，不含 `/aoa:`。 */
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
    const names = [core, ...this.#completing()].join("|");
    if (new RegExp(`^/aoa:(?:${names}) $`).test(text)) this["tryTriggerAutocomplete"]();
  }
}
