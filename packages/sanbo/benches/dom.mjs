function element(localName, attributes, childNodes = []) {
  return { nodeType: 1, localName, attributes, childNodes }
}

function text(data) {
  return { nodeType: 3, data }
}

function catalogTree() {
  const sections = Array.from({ length: 16 }, (_, section) => {
    const cards = Array.from({ length: 78 }, (_, item) => {
      const id = section * 78 + item
      const title = `Café 茶 🍵 ${id}`
      const image = { src: `/images/${id}.webp` }
      if (id % 4) image.alt = title
      return element('article', { id: `product-${id}` }, [
        element('h2', {}, [text(title)]),
        element('a', { href: `/products/${id}` }, [text('View product')]),
        element('img', image),
        element('span', { class: 'price' }, [text(`€${id % 100}.99`)]),
      ])
    })
    return element('section', { id: `category-${section}` }, cards)
  })
  return { nodeType: 9, childNodes: [element('main', {}, sections)] }
}

function audit(root) {
  const pending = [root]
  const result = { nodes: 0, productLinks: 0, imagesWithoutAlt: 0, teaHeadings: 0 }
  while (pending.length) {
    const node = pending.pop()
    result.nodes++
    if (node.nodeType === 3) continue
    if (node.localName === 'a' && node.attributes.href.startsWith('/products/'))
      result.productLinks++
    if (node.localName === 'img' && !node.attributes.alt) result.imagesWithoutAlt++
    if (node.localName === 'h2' && node.childNodes[0].data.startsWith('Café 茶 🍵'))
      result.teaHeadings++
    for (const child of node.childNodes) pending.push(child)
  }
  return result
}

export function domWorkloads() {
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
