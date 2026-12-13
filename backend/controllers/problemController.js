// controller: decides what to do when a route is hit
// the only values the frontend can filter by; anything else is a client mistake
const DIFFICULTIES = ['easy', 'medium', 'hard']

// STUB: replace with problem files loaded at startup (like articles)
// kept in the file so the frontend can build the problem page before the real shape is settled
const PROBLEMS = [
  {
    slug: 'order-status-updates',
    title: 'Design Uber Eats order status updates',
    difficulty: 'easy',
    summary: 'Show a customer live progress of their order, from placed to delivered.',
    statement: 'After a customer places an Uber Eats order, the app shows its status as it moves from placed to preparing, picked up and delivered. Design the system that pushes these updates to the customer.',
    requirements: [
      'Show the current status within 2 seconds of a change',
      'Show the full status history of an order',
      'Keep working when the customer briefly loses connection',
    ],
    constraints: [
      '1 million orders are active at peak',
      'Each order changes status about 5 times',
      'Sending a push notification costs about $0.0001',
    ],
    examples: [
      {
        input: 'Restaurant marks order 4821 as picked up',
        output: 'The customer app shows "Picked up" within 2 seconds',
        explanation: 'The status change is published once and fanned out only to the devices watching that order.',
      },
    ],
    hints: [
      'Compare polling with a long-lived connection and count the requests each makes',
      'What should a reconnecting app ask for to catch up on missed updates?',
    ],
  },
  {
    slug: 'restaurant-search',
    title: 'Design Uber Eats restaurant search',
    difficulty: 'medium',
    summary: 'Let customers find open restaurants near them by name, cuisine or dish.',
    statement: 'A customer types "pad thai" into Uber Eats. Design the search that returns open restaurants that can deliver to their address, ranked by relevance and delivery time.',
    requirements: [
      'Return results in under 300 ms at the 95th percentile',
      'Only show restaurants that are open and deliver to the customer address',
      'Rank by text match, distance and estimated delivery time',
    ],
    constraints: [
      '500 thousand restaurants and 50 million dishes are indexed',
      'Search traffic peaks at 20 thousand requests per second at dinner time',
      'Menu changes must be searchable within 1 minute',
    ],
    examples: [
      {
        input: 'Query "pad thai" from a downtown address at 7 pm',
        output: 'Open Thai restaurants within delivery range, nearest and fastest first',
        explanation: 'Text match picks candidates, then a geo filter and delivery estimate narrow and order them.',
      },
    ],
    hints: [
      'Where should the open-now and delivery-range checks happen: in the index or after it?',
      'How would you keep the index fresh when a restaurant changes its menu?',
    ],
  },
]

// the list page only needs a card, so full statements are left out to keep the response small
const toSummary = ({ slug, title, difficulty, summary }) => ({ slug, title, difficulty, summary })

const createProblemController = () => {
  // an unknown difficulty is a client mistake; say so (400) rather than return an empty list that hides the typo
  const getProblems = (req, res) => {
    const { difficulty } = req.query
    if (difficulty !== undefined && !DIFFICULTIES.includes(difficulty)) {
      return res.status(400).json({ error: `difficulty must be one of ${DIFFICULTIES.join(', ')}` })
    }
    const problems = PROBLEMS.filter((p) => !difficulty || p.difficulty === difficulty).map(toSummary)
    res.status(200).json({ problems })
  }

  // a missing slug must be a JSON 404 the frontend can show, not an HTML error page
  const getProblem = (req, res) => {
    const problem = PROBLEMS.find((p) => p.slug === req.params.slug)
    if (!problem) return res.status(404).json({ error: 'Problem not found' })
    res.status(200).json({ problem })
  }

  return { getProblems, getProblem }
}

module.exports = { createProblemController }
