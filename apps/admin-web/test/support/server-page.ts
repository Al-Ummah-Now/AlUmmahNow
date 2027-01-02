/** A server page as an element the tests can mount: its async components are awaited, the client ones stay as they are. */
import * as React from 'react';

const isAsync = (type: unknown): type is (props: object) => Promise<React.ReactNode> => typeof type === 'function' && type.constructor.name === 'AsyncFunction';

export async function resolveServer(node: React.ReactNode): Promise<React.ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolveServer)) as unknown as React.ReactNode;
  if (!React.isValidElement(node)) return node;
  const props = node.props as { children?: React.ReactNode };
  if (isAsync(node.type)) {
    const shown = await resolveServer(await node.type(props));
    return node.key === null ? shown : React.createElement(React.Fragment, { key: node.key }, shown);
  }
  if (props.children === undefined) return node;
  const children = await resolveServer(props.children);
  return Array.isArray(children) && Array.isArray(props.children) ? React.cloneElement(node, {}, ...children) : React.cloneElement(node, {}, children);
}
