export function restoreGlobals<K extends PropertyKey>(previous: Map<K, PropertyDescriptor | undefined>): void {
	for (const [key, descriptor] of previous) {
		try {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
			else Object.defineProperty(globalThis, key, descriptor);
		} catch {
			// Continue restoring other globals if the host made this one non-configurable.
		}
	}
	previous.clear();
}
