export class RefIds {
  private counter = 0;

  reserve(count: number): number {
    const first = this.counter + 1;
    this.counter += count;
    return first;
  }
}
