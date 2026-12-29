import { defineService } from 'e2e';

export const locks = defineService({
  async *start() {
    const owners = new Map<string, string>();

    yield {
      tryAcquire(name: string, owner: string) {
        if (!owners.has(name)) owners.set(name, owner);
        return owners.get(name) === owner;
      },
      release(name: string, owner: string) {
        if (owners.get(name) === owner) owners.delete(name);
      },
    };
  },
});
