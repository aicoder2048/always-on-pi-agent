import { CustomEditor } from "@earendil-works/pi-coding-agent";

export class CommandEditor extends CustomEditor {
  override handleInput(data: string) {
    const before = this.getText();
    super.handleInput(data);
    if (this.isShowingAutocomplete()) return;

    const text = this.getText();
    if (text === before || this.getCursor().col !== text.length) return;
    if (
      /^\/aoa:(?:agent(?: (?:main|worker))?|words|news|goals(?: (?:pause|resume|cancel|grant|revoke|accept|reject))?|memory|thread|inbox|approvals(?: (?:approve|deny))?|outbox) $/.test(
        text,
      )
    )
      this["tryTriggerAutocomplete"]();
  }
}
