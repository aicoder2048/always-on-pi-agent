import { CustomEditor } from "@earendil-works/pi-coding-agent";

export class CommandEditor extends CustomEditor {
  override handleInput(data: string) {
    const before = this.getText();
    super.handleInput(data);
    if (this.isShowingAutocomplete()) return;

    const text = this.getText();
    if (text === before || this.getCursor().col !== text.length) return;
    if (/^\/(?:agent|timer) (?:\S+ )?$/.test(text) || text === "/timer chat every ")
      this["tryTriggerAutocomplete"]();
  }
}
