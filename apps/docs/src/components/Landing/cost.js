import Link from '@docusaurus/Link';
import clsx from 'clsx';

import styles from './reference.module.css';
import sceneStyles from './styles.module.css';

const COST_PAGE = '/docs/deep-dives/runner-token-maxing';

const COSTS = [
  {
    title: 'You pay a flat rate',
    body: 'Unused quota disappears at the reset. See what is left on each account, then give it more work.',
    link: { to: `${COST_PAGE}#see-what-is-left`, label: 'Check your quota' },
  },
  {
    title: 'You pay per token',
    body: 'Every check that explores the app again is on the bill. Write a recipe once and replay it after each change.',
    link: { to: `${COST_PAGE}#flat-rate-or-api-prices`, label: 'Keep an API bill down' },
  },
  {
    title: 'You want a cheaper model',
    body: 'Give both models the same task in Evals and compare the results. This part is still alpha.',
    link: { to: `${COST_PAGE}#match-the-model-to-the-work`, label: 'Match the model to the work' },
  },
];

export function Cost() {
  return (
    <section id="cost" className={sceneStyles.scene}>
      <h2>Pay a model once to find the way.</h2>
      <p className={sceneStyles.lead}>
        An agent that explores your app spends tokens on every step. A recipe saves those steps, and
        Farmslot replays them in the real app without a model.
      </p>
      <ul className={clsx(styles.cases, styles.costs)}>
        {COSTS.map(({ title, body, link }) => (
          <li key={title}>
            <h3>{title}</h3>
            <p>{body}</p>
            <Link to={link.to}>{link.label}</Link>
          </li>
        ))}
      </ul>
      <p className={sceneStyles.note}>
        Writing a recipe costs tokens, and so does an agent that reads the result. You save when you
        reuse it.
      </p>
    </section>
  );
}
