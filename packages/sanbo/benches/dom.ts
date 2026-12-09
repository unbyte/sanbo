import type { Workload } from './runtimes'

type DomNode = ElementNode | ReturnType<typeof text> | { nodeType: 9; childNodes: ElementNode[] }

interface ElementNode<Child extends DomNode = DomNode> {
  nodeType: 1
  localName: string
  attributes: Record<string, string>
  childNodes: Child[]
}

function element<Child extends DomNode = never>(
  localName: string,
  attributes: Record<string, string>,
  childNodes: Child[] = [],
): ElementNode<Child> {
  return { nodeType: 1, localName, attributes, childNodes }
}

function text(data: string) {
  return { nodeType: 3 as const, data }
}

function catalogTree({ descriptiveLabels = false } = {}) {
  const sections = Array.from({ length: 16 }, (_, section) => {
    const cards = Array.from({ length: 78 }, (_, item) => {
      const id = section * 78 + item
      const title = `Café 茶 🍵 ${id}`
      const image: Record<string, string> = { src: `/images/${id}.webp` }
      if (id % 4 || descriptiveLabels) image.alt = title
      return element('article', { id: `product-${id}` }, [
        element('h2', {}, [text(title)]),
        element('a', { href: `/products/${id}` }, [
          text(descriptiveLabels ? `View ${title}` : 'View product'),
        ]),
        element('img', image),
        element('span', { class: 'price' }, [text(`€${id % 100}.99`)]),
      ])
    })
    return element('section', { id: `category-${section}` }, cards)
  })
  return { nodeType: 9 as const, childNodes: [element('main', {}, sections)] }
}

function audit(root: DomNode) {
  const pending = [root]
  const result = { nodes: 0, productLinks: 0, imagesWithoutAlt: 0, teaHeadings: 0 }
  for (let node = pending.pop(); node; node = pending.pop()) {
    result.nodes++
    if (node.nodeType === 3) continue
    if (node.nodeType === 1) {
      if (node.localName === 'a' && node.attributes.href.startsWith('/products/'))
        result.productLinks++
      if (node.localName === 'img' && !node.attributes.alt) result.imagesWithoutAlt++
      if (node.localName === 'h2') {
        const heading = node.childNodes[0]
        if (heading?.nodeType === 3 && heading.data.startsWith('Café 茶 🍵')) result.teaHeadings++
      }
    }
    for (const child of node.childNodes) pending.push(child)
  }
  return result
}

export function domWorkloads(): Workload[] {
  const input = catalogTree()
  const expected = { nodes: 10002, productLinks: 1248, imagesWithoutAlt: 312, teaHeadings: 1248 }
  return [
    { name: 'DOM tree', input, entry: audit, expected },
    {
      name: 'DOM tree as JSON text',
      input,
      encodeInput: JSON.stringify,
      entry: `text => (${audit})(JSON.parse(text))`,
      expected,
    },
  ]
}

function labelProducts(root: ReturnType<typeof catalogTree>) {
  for (const section of root.childNodes[0].childNodes) {
    for (const card of section.childNodes) {
      const [heading, link, image] = card.childNodes
      const title = heading.childNodes[0].data
      link.childNodes[0].data = `View ${title}`
      image.attributes.alt ??= title
    }
  }
  return root
}

export function domRoundTrips(): Workload[] {
  const input = catalogTree()
  const expected = catalogTree({ descriptiveLabels: true })
  return [
    { name: 'edit DOM, tree → tree', input, entry: labelProducts, expected },
    {
      name: 'edit DOM, tree → JSON',
      input,
      entry: `tree => JSON.stringify((${labelProducts})(tree))`,
      decodeResult: JSON.parse,
      expected,
    },
    {
      name: 'edit DOM, JSON → JSON',
      input,
      encodeInput: JSON.stringify,
      entry: `text => JSON.stringify((${labelProducts})(JSON.parse(text)))`,
      decodeResult: JSON.parse,
      expected,
    },
  ]
}
